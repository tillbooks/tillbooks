/**
 * G16, the shell's chrome slots and their reserved providers.
 *
 * THE SLOT CONTRACT (design §6b): a named slot has a fixed position and a height budget; **absence
 * renders nothing** (no placeholder, no "coming soon"); no slot may delay the rail's first paint; and
 * each slot occupant sits behind an error boundary that degrades ONLY that slot. Reserved providers
 * (`AgentPendingProvider`, `NotificationsProvider`) default to "no data", so until A35 / G06 wire a
 * real reader the slot is silent, which is the honest state and not a gap.
 */
import { Component, createContext, useContext, useEffect, useState, type ReactNode } from 'react';

import { useT } from '../i18n';
import { useFeedback } from '../components/FeedbackProvider';
import { Tooltip } from '../components/Tooltip';
import { useAttentionSummary } from '../surfaces/Attention/attentionSummary';
import { usePref } from '../lib/prefs';
import { useClient } from '../lib/client-context';
import { isErr } from '../lib/client';
import { useWorkspaceId } from './workspace';
import { BANK_NEEDS_YOU_QUEUE } from '../surfaces/Bank/bankGroups';
import { parseInbox } from '../surfaces/Bank/model';
import { OPENED_FROM, SURFACE_CATALOG } from './nav';

/* ------------------------------------------------------------------ the per-slot error boundary */

/** The compact, reportable fallback a broken slot degrades to (design §3f). */
function SlotError({ slot }: { slot: string }) {
  const t = useT();
  const feedback = useFeedback();
  return (
    <div className="slot-error" role="status">
      <span className="slot-error-text">{t('shell.slotError')}</span>
      {feedback !== null && (
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={() => feedback.open({ kind: 'bug', subject: slot })}
        >
          {t('crash.action.report')}
        </button>
      )}
    </div>
  );
}

/**
 * Keep one broken fragment from taking the shell down with it (design §3f), mirroring the router's
 * own per-route `RouteCrash`. A thrown slot renders `SlotError`; every other slot and the rail keep
 * working.
 */
export class SlotBoundary extends Component<{ slot: string; children: ReactNode }, { failed: boolean }> {
  constructor(props: { slot: string; children: ReactNode }) {
    super(props);
    this.state = { failed: false };
  }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  render() {
    if (this.state.failed) return <SlotError slot={this.props.slot} />;
    return this.props.children;
  }
}

/* --------------------------------------------------------------- the agent pending-approval count */

/**
 * A35's pending-approvals count. `null` means "no provider or unknown", and an unknown count renders
 * ABSENT, never `0` (data honesty, design story 11.3). Reserved here; A35 supplies the real reader.
 */
const AgentPendingContext = createContext<number | null>(null);

export function AgentPendingProvider({ count, children }: { count: number | null; children: ReactNode }) {
  return <AgentPendingContext.Provider value={count}>{children}</AgentPendingContext.Provider>;
}

export function useAgentPending(): number | null {
  return useContext(AgentPendingContext);
}

/** The count badge on the `/agent` rail entry. Renders nothing at zero or when unknown. */
export function AgentBadge() {
  const t = useT();
  const count = useAgentPending();
  if (count === null || count <= 0) return null;
  const shown = count > 99 ? '99+' : String(count);
  return (
    // A real accessible name, never the `title` attribute (DESIGN.md, Interaction: real tooltips).
    <span className="rail-badge" role="img" aria-label={t('shell.agent.pending', { count: shown })}>
      {shown}
    </span>
  );
}

/* ------------------------------------------------------------- the G15 attention count (railAttention) */

/**
 * G15's rail count, filling the reserved `railAttention` slot (design §3b). It reads the one
 * `attention_summary` for the active workspace and renders the total as TEXT plus a neutral glyph,
 * spending ZERO accent. It shows a count or nothing (F-05, K-02 D137): NOTHING while loading and
 * nothing for a true zero (a placeholder glyph beside the label read as a broken figure), a muted
 * WARNING glyph on failure (which CLEARS any previous number rather than leaving a stale one), and
 * the number otherwise (`999+` past the cap, D222). When `visibleQueues == 0` the total is
 * null and the row renders label-only, because hiding it would leave the padlock unreachable (story
 * 4.5); the row still opens the hub. On a workspace switch the count clears BEFORE the new one arrives
 * and an in-flight answer for a no-longer-active workspace is discarded (stories 6.1, 6.2).
 *
 * LIVE since 30.09.2026: the count is the shared store's (`useAttentionSummary`), the SAME read the
 * Übersicht list renders, refreshed every minute while the tab is visible, on focus, and right after an
 * act on the hub. A refresh is quiet (the number stays until the next one lands).
 */
export type AttentionBadgeState =
  | { kind: 'none' }
  | { kind: 'error' }
  /** D276: `words` says what the figure counts (its hover words and its accessible name); `lines` its parts, one a line. */
  | { kind: 'count'; shown: string; words?: string; lines?: readonly string[] };

export function useAttentionBadge(): AttentionBadgeState {
  const t = useT();
  const state = useAttentionSummary();
  // K-02 (D137): while the count is on its way the badge renders NOTHING. The muted pip it used to
  // show read as a stray dot beside "Pendenzen" for the first second of every load; the badge now
  // shows a count or is absent (the F-05 rule), and the row does not reflow because the badge sits
  // at the row's end, outside the label's measure.
  const [counts] = usePref<string>('nav.counts');
  // D222: `nav.counts = none` turns every count off, Pendenzen's included.
  if (counts === 'none') return { kind: 'none' };
  if (state.status === 'error') return { kind: 'error' };
  if (state.status !== 'ok') return { kind: 'none' };
  // ok: total === null is the denied case (label only). Zero renders NOTHING (F-05, friction ledger
  // Phase 2): the badge shows a count or is absent, never a placeholder glyph. The dash it used to
  // render on an empty queue read as a broken figure beside a strip that said nothing waits.
  const total = state.data.total;
  if (total === null || total === 0) return { kind: 'none' };
  // D276: the figure says what it counts, on hover and as its name.
  return { kind: 'count', shown: shownCount(total), words: t(`nav.countPendenzen.${plural(total)}`, { count: total }) };
}

/** The shown form of a menu count: the number, or `999+` past the cap. D222: 2-3 digit counts read in full (the
 *  owner's real-shaped data: Pendenzen 147, Bankzeilen 134); it was `99+` before. */
function shownCount(n: number): string {
  return n > 999 ? '999+' : String(n);
}

/** D276: one menu figure and its words. `short` names it inside a group's words, `words` on its own row. */
export interface CountPart {
  count: number;
  short: string;
  words: string;
}

type Translate = ReturnType<typeof useT>;
type Summary = { routes: { route: string; count: number }[]; queues?: { queueId: string; count: number; route?: string }[] };

/** D276: the queues whose figure has its own words in the menu (`nav.countPart.<key>`, `nav.countDetail.<key>`). */
const QUEUE_WORDS: Readonly<Record<string, string>> = {
  bank_statement_gap: 'gap',
  bank_fetch_failed: 'fetchFailed',
  bank_activation: 'activation',
  bank_keys_review: 'keysReview',
};

/** A page's name in words, for a figure whose queue has no words of its own. */
function pageName(t: Translate, path: string): string {
  const surface = SURFACE_CATALOG.find((s) => s.path === path);
  return surface === undefined ? path : t(surface.labelKey);
}

function plural(n: number): 'one' | 'other' {
  return n === 1 ? 'one' : 'other';
}

/** One queue's figure in words: its own words where the menu has them, else what waits on its page. */
function queuePart(t: Translate, queueId: string, count: number, path: string): CountPart {
  const key = QUEUE_WORDS[queueId];
  if (key === undefined) {
    const generic = t(`nav.countPart.page.${plural(count)}`, { count, page: pageName(t, path) });
    return { count, short: generic, words: generic };
  }
  const short = t(`nav.countPart.${key}.${plural(count)}`, { count });
  return { count, short, words: `${short}: ${t(`nav.countDetail.${key}`)}` };
}

/**
 * D276, THE ONE SOURCE of a page's menu figure: what its row shows, in a number and in words. A folded group adds
 * exactly these figures of its rows, so the group's number is always the sum of the numbers it shows when open.
 * `/bank` is the D271 figure (`nav.bank_count`); every other page is the engine's route count, named by its queues.
 */
export function pageCountOf(t: Translate, path: string, data: Summary, bank: CountPart | null): CountPart | null {
  if (path === BANK_ROUTE) return bank === null || bank.count === 0 ? null : bank;
  // A page without a row of its own is counted on the row it opens from (assets-3: a prepared run on «Anlagen»).
  const here = (route: string | undefined): boolean => route === path || (route !== undefined && OPENED_FROM[route] === path);
  const hit = { count: data.routes.filter((r) => here(r.route)).reduce((sum, r) => sum + r.count, 0) };
  if (hit.count <= 0) return null;
  const parts = (data.queues ?? []).filter((q) => here(q.route) && q.count > 0).map((q) => queuePart(t, q.queueId, q.count, path));
  // An older engine names no route per queue: the page's figure in plain words.
  if (parts.length === 0 || parts.reduce((sum, p) => sum + p.count, 0) !== hit.count) {
    const generic = t(`nav.countPart.page.${plural(hit.count)}`, { count: hit.count, page: pageName(t, path) });
    return { count: hit.count, short: generic, words: generic };
  }
  if (parts.length === 1) return { ...parts[0], count: hit.count };
  const short = t(`nav.countPart.page.${plural(hit.count)}`, { count: hit.count, page: pageName(t, path) });
  return { count: hit.count, short, words: `${short}: ${parts.map((p) => p.short).join(', ')}` };
}

/** Which rows count at all (`nav.counts`): every page (`all`), only Pendenzen, or none. */
function pagesCount(counts: string): boolean {
  return counts !== 'none' && counts !== 'pending_only';
}

/**
 * D222: the count of what waits for ONE page (its route), from the same shared summary the Pendenzen badge reads.
 * `nav.counts` decides which rows count at all. A loading, failed or zero count renders nothing, like the badge (F-05).
 * D276: the state carries its words (`pageCountOf`), the hover words and the accessible name of the figure.
 */
export function useRouteCount(path: string): AttentionBadgeState {
  const t = useT();
  const state = useAttentionSummary();
  const [counts] = usePref<string>('nav.counts');
  const on = pagesCount(counts);
  const bank = useBankCount(path === BANK_ROUTE && on);
  if (!on || state.status !== 'ok') return { kind: 'none' };
  const part = pageCountOf(t, path, state.data, bank);
  return part === null ? { kind: 'none' } : { kind: 'count', shown: shownCount(part.count), words: part.words };
}

/** The Bankzeilen page. */
export const BANK_ROUTE = '/bank';

/**
 * D271 (`nav.bank_count`): what the Bankzeilen count counts and its words on hover. `needs_you` (the default): the
 * engine's `bank_lines_waiting` queue, the lines with no account and no proposal, which is literally the Bank page's
 * first group «Brauchen dich» (`bankNeedsYou`, one definition). `open`: every open bank line (the engine's open total).
 * D276: `short` is its name inside a group's words («4 Bankzeilen brauchen dich»).
 */
export function useBankCount(active: boolean): CountPart | null {
  const t = useT();
  const state = useAttentionSummary();
  const [mode] = usePref<string>('nav.bank_count');
  const open = useBankOpenTotal(active && mode === 'open', state.status === 'ok' ? state.data : null);
  if (!active || state.status !== 'ok') return null;
  if (mode === 'open') {
    return open === null
      ? null
      : { count: open, short: t(`nav.countPart.bankOpen.${plural(open)}`, { count: open }), words: t(`nav.bankCount.open.${plural(open)}`, { count: open }) };
  }
  const queue = state.data.queues?.find((q) => q.queueId === BANK_NEEDS_YOU_QUEUE);
  // An older engine without `queues[]`: the page's route count, as before.
  const count = queue?.count ?? (state.data.queues === undefined ? (state.data.routes.find((r) => r.route === BANK_ROUTE)?.count ?? 0) : 0);
  return { count, short: t(`nav.countPart.bankNeedsYou.${plural(count)}`, { count }), words: t(`nav.bankCount.needsYou.${plural(count)}`, { count }) };
}

/** D276: the menu's «Brauchen dich» figure from the shared summary (the `bank_lines_waiting` queue), or null while unknown. */
export function useBankNeedsYou(): number | null {
  const state = useAttentionSummary();
  if (state.status !== 'ok') return null;
  const queue = state.data.queues?.find((q) => q.queueId === BANK_NEEDS_YOU_QUEUE);
  return queue?.count ?? (state.data.queues === undefined ? (state.data.routes.find((r) => r.route === BANK_ROUTE)?.count ?? 0) : 0);
}

/** D276: what a Bankzeilen tile leads with, the menu's figure (`nav.bank_count`) and its words, and the line under it. */
export interface BankLead {
  count: number;
  /** The word beside the figure («brauchen dich», «offen»). */
  word: string;
  /** The figure's words on hover and as its name, the menu's own. */
  words: string;
  /** The other two figures, small under it («17 offen · 13 mit Vorschlag»). */
  sub: string;
}

/**
 * D276 (pick A «Gleiche Zahl, gleiche Worte»): a Bankzeilen tile leads with the figure the menu shows, with the same
 * words; under `nav.bank_count = needs_you` (the default) «4 brauchen dich» with «17 offen · 13 mit Vorschlag» below,
 * under `open` «17 offen» with «13 mit Vorschlag · 4 brauchen dich». `needs` null (not known yet): no lead.
 */
export function useBankLead(open: number, proposals: number, needs: number | null): BankLead | null {
  const t = useT();
  const [mode] = usePref<string>('nav.bank_count');
  if (needs === null) return null;
  // A part that counts nothing is left out of the line («34 offen», never «· 0 mit Vorschlag»).
  const line = (parts: [string, number][]): string =>
    parts.filter(([, n]) => n > 0).map(([key, n]) => t(`nav.bankTile.${key}.${plural(n)}`, { count: n })).join(' · ');
  if (mode === 'open') {
    return { count: open, word: t('nav.bankTile.openWord'), words: t(`nav.bankCount.open.${plural(open)}`, { count: open }), sub: line([['proposalsPart', proposals], ['needsPart', needs]]) };
  }
  return { count: needs, word: t(`nav.bankTile.needsYouWord.${plural(needs)}`), words: t(`nav.bankCount.needsYou.${plural(needs)}`, { count: needs }), sub: line([['openPart', open], ['proposalsPart', proposals]]) };
}

/** The engine's count of open bank lines, read again whenever the shared summary is (`refresh`). */
function useBankOpenTotal(enabled: boolean, refresh: unknown): number | null {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [total, setTotal] = useState<{ ws: string; n: number } | null>(null);
  useEffect(() => {
    if (!enabled || workspaceId === null) return undefined;
    let live = true;
    void client.call('list_bank_inbox', { workspaceId, status: 'open', limit: 1 }).then(({ body }) => {
      if (!live || isErr(body)) return;
      const parsed = parseInbox(body);
      if (parsed !== null) setTotal({ ws: workspaceId, n: parsed.total });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, enabled, refresh]);
  return enabled && total !== null && total.ws === workspaceId ? total.n : null;
}

/**
 * D222, D276: what waits on a folded group's pages: the SAME figures its rows show (`pageCountOf`, one source), added,
 * so the folded number is the sum of the numbers the opened group shows. Its words name the group and each part on a
 * line («6 warten in Bank», «4 Bankzeilen brauchen dich», «2 Lücken in Bankkonten»). Nothing when nothing waits or
 * counts are off (`nav.counts`, `nav.folded_count`).
 */
export function useGroupCount(paths: readonly string[], group: string): AttentionBadgeState {
  const t = useT();
  const state = useAttentionSummary();
  const [counts] = usePref<string>('nav.counts');
  const [folded] = usePref<string>('nav.folded_count');
  const on = pagesCount(counts) && folded !== 'none';
  const bank = useBankCount(on && paths.includes(BANK_ROUTE));
  if (!on || state.status !== 'ok') return { kind: 'none' };
  const parts = [...new Set(paths)].map((path) => pageCountOf(t, path, state.data, bank)).filter((p): p is CountPart => p !== null);
  if (parts.length === 0) return { kind: 'none' };
  const total = parts.reduce((sum, p) => sum + p.count, 0);
  const head = t(`nav.countGroup.${plural(total)}`, { count: total, group });
  const lines = parts.map((p) => p.short);
  return { kind: 'count', shown: shownCount(total), words: `${head}: ${lines.join(', ')}`, lines: [head, ...lines] };
}

/** The words of a badge state, for an accessible name: the count is never colour or position alone. */
export function attentionBadgeName(t: (key: string, params?: Record<string, string | number>) => string, badge: AttentionBadgeState): string | null {
  if (badge.kind === 'error') return t('attention.rail.error');
  if (badge.kind === 'count') return badge.words ?? t('attention.rail.count', { count: badge.shown });
  return null;
}

export function AttentionBadge() {
  const t = useT();
  const badge = useAttentionBadge();
  if (badge.kind === 'none') return null;
  if (badge.kind === 'error') {
    return (
      <span className="rail-badge rail-badge--warn" role="img" aria-label={t('attention.rail.error')}>
        <span aria-hidden="true">!</span>
      </span>
    );
  }
  const words = attentionBadgeName(t, badge) ?? badge.shown;
  return (
    <span className="rail-badge rail-badge--attention" role="img" aria-label={words}>
      <Tooltip content={words}>
        <span className="rail-count__figure" tabIndex={-1}>
          {badge.shown}
        </span>
      </Tooltip>
    </span>
  );
}

/* ---------------------------------------------------------------------------- the G06 bell (slot) */

/** A reserved notifications reader. `null` (the default) renders no bell at all (G06 not wired). */
const NotificationsContext = createContext<{ unread: number } | null>(null);

export function NotificationsProvider({
  value,
  children,
}: {
  value: { unread: number } | null;
  children: ReactNode;
}) {
  return <NotificationsContext.Provider value={value}>{children}</NotificationsContext.Provider>;
}

/** The G06 bell in the rail footer utility cluster. Silent (renders `null`) until G06 provides a reader. */
export function NotificationBell() {
  const provider = useContext(NotificationsContext);
  if (provider === null) return null; // no occupant: the slot emits no DOM.
  const { unread } = provider;
  return (
    <span className="rail-bell" aria-label={String(unread)}>
      <span aria-hidden="true">◔</span>
      {unread > 0 && <span className="rail-badge">{unread > 99 ? '99+' : unread}</span>}
    </span>
  );
}

/* The E07 trust indicator is no longer a slot of its own: since K-01 (D137) the egress state is the
   dot of the environment pill (`RailStatusMenu`), with its words in the pill's accessible name and in
   the pill's menu, so the footer stays one row. */
