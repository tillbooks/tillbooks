/**
 * D201 pick B (owner, 15.11.2026): the agent's suggestions as a CARD in the Übersicht's grid, placed first
 * and over the whole row by default, moved, hidden and resized like every other item (`overview.tiles`,
 * id `suggestions`). It replaced the "Wartet auf dich" list (`AttentionStrip`, kept behind the setting
 * `overview.waiting_list`).
 *
 * WHAT IT SHOWS. The open Vorschläge (`list_drafted_actions`, status `pending`), one line each, drawn by the
 * ONE Vorschlag row of /agent and Pendenzen (`VorschlagRow`, D197 point 4, imported as it is): the subject,
 * the accounts it books, the date and the signed amount. Freigeben and Ablehnen sit in the row (DESIGN.md
 * "What the agent proposes"), and Ablehnen is one click that asks nothing (D204: nobody types a reason).
 * The head carries the count; at most five rows show, and "Alle ansehen" opens Pendenzen for the rest.
 *
 * D207 (owner, 16.11.2026): the card draws the SAME line as Pendenzen (`VorschlagLine`): a click on a row opens
 * its details below, three icons named with one word each (Freigeben, "Freigeben und künftig automatisch" on a
 * bank booking to accounts, Ablehnen), no overflow menu. The one click approves, then saves the Buchungsregel
 * from the booked line, exactly as Pendenzen does (`../Attention/autoRule.tsx`), and the card says what came of
 * the rule in one line under its head (Rückgängig, or the reason and Erneut versuchen). Account names resolve
 * through the shared chart read, which also knows an account named by its number (`useAccountNames`).
 *
 * D208 (owner, 18.11.2026): the card draws the calm row of Pendenzen (`../Attention/PendenzLine`): one line, the
 * source glyph, the plus of incoming money, a click opens one line to change the booking text, the account and
 * the MWST code, the star keeps it as a Buchungsregel. No frame: the card is its heading on the page ground, no
 * radius, no border, no rule between rows.
 *
 * D214 point 2 (owner, 20.11.2026, pick A): on the Übersicht the card is a CARD again, with the ground, radius,
 * edge and padding every tile has (`overview.suggestions_frame = card`, the default); `none` keeps D208's
 * frameless look. Pendenzen, where the list is the page, stays frameless.
 *
 * Rows are acted on where they appear: a decided row leaves at once with the Arrive and leave moment, and
 * the hub, the rail count and this card read again (`announceAttentionChanged`). A refused act claims no
 * outcome: the row stays and says the engine's reason under its subject.
 *
 * STATES. Loading: a skeleton of three rows. Denied: the padlock. Failed: the read error with a retry.
 * Nothing open: one calm line (`overview.suggestions_empty = line`, the default); with `hide` the page
 * drops the card from the grid instead. A workspace switch resets everything (D153).
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useArriveLeave } from '../../lib/motion';
import { useI18n } from '../../i18n';
import { useCan, useCapabilities } from '../../lib/capabilities';
import { consequenceSentence } from '../../lib/approval-tiers';
import { SignedAmount } from '../../components/SignedAmount';
import { Status } from '../../components/Status';
import { ActionFeedback } from '../../components/ActionFeedback';
import { AgentMarkGlyph, CashInGlyph, CashOutGlyph, ChevronDownGlyph, ChevronRightGlyph, KIND_GLYPHS, PayoutGlyph, PercentGlyph, UndoGlyph, VOCABULARY, type GlyphProps } from '../../components/icons';
import type { ReactNode } from 'react';
import { ErrorBanner, PermissionDenied, Skeleton, refusalText, useSkeletonHold } from '../../components/states';
import { businessDate, parseVorschlaege, recordRouteOf, rowFacts, type RowFacts, type VorschlagItem } from '../Agent/vorschlagView';
import { accountsPhrase, readbackRows } from '../Agent/vorschlagDetails';
import { noFileWords } from '../Agent/noFileWords';
import { PendenzLine, type LineCommit, type OpenLineSpec } from '../Attention/PendenzLine';
import { booksLike, draftLegs, editableLeg, missingBeleg, prefillText, ruleWords, shownSlotOf, slotRuleOf, sourceOf, textRuleOf, useLineContext, type RuleInfo, type ShownSlot } from '../Attention/lineContext';
import { leftOpenWords } from '../Bank/payoutWarning';
import { commitOpenLine, lineKeysFor, type LineKeys } from '../Attention/openLineCommit';
import { useAttentionSettings } from '../Attention/useAttentionSettings';
import { useAccountNames } from '../Agent/useAccountNames';
import { ATTENTION_CHANGED_EVENT, announceAttentionChanged } from '../Attention/attentionSummary';
import { RuleConfirm, clearSavedRule, newRuleKey, planAccountsWords, readRuleSlot, repinAfterSlotChange, rulePlanOf, ruleRefusalText, saveRuleFromBooking, useAutoRuleConfirm, type RuleOutcome, type RulePlan } from '../Attention/autoRule';
import type { Err } from '../../lib/client';
import { usePref } from '../../lib/prefs';
import { useSetting } from '../../lib/useSetting';
import { BatchConfirm, SelectionDock, batchTotalsOf, parseBatchAnswer } from '../Attention/Batch';
import { cardFacts } from './suggestionFacts';
import { CARD_PENDENZ_QUEUES, SUGGESTION_KINDS, WIDE_SCREEN_PX, batchApprovable, batchRejectable, groupSums, groupSuggestions, idsToSend, isVatAccountNumber, kindOf, kindOfPendenz, newestFirst, postsEntry, rowsPerGroup, selectable, type DecideContext, type SuggestionKind } from './suggestionGroups';
import { parseItem, type Item as AttentionItem } from '../Attention/model';
import { VatAgentRow, VatDueMarks, isVatPeriodStep, oneVatRowPerPeriod, vatPeriodName, vatPeriodVorschlaege } from './VatDueRow';
import { itemSubtitle, itemTitle } from '../Attention/itemText';
import { IssueDunningConfirm } from '../Attention/IssueDunningConfirm';
import { useApprovalQuestion, type ApprovalSeen } from '../Agent/approvalQuestion';
import { IconButton } from '../../components/IconButton';
import { Fill } from './Fill';
import { BzGrid, BzLine, BzLookScope, bzListDate, useBzColumnsFrom, useNarrowBox, useReceiptColumn } from '../../components/Buchungszeile/Buchungszeile';
import './SuggestionsCard.css';
import { bookDayOf } from '../../lib/bookDay';

/** How many suggestions the card lists; "Alle ansehen" opens the rest in Pendenzen. */
export const SUGGESTION_ROWS = 5;

/** The confirming line names this many, then counts the rest. */
const NAMES_SHOWN = 3;

/** What `undo_bookings` came to: how many went back, how many of those wait again, and what stayed with its cause. */
export function parseUndo(body: unknown): { undone: number; waiting: number; kept: { id: string; refusal: Err }[] } {
  const raw = (body as { items?: unknown }).items;
  const list = Array.isArray(raw) ? (raw as { actionId?: unknown; ok?: unknown; result?: { drafted?: unknown; refiledActionId?: unknown }; refusal?: Err }[]) : [];
  const went = list.filter((item) => item.ok === true && item.result?.drafted !== true);
  return {
    undone: went.length,
    waiting: went.filter((item) => typeof item.result?.refiledActionId === 'string').length,
    kept: list.flatMap((item) => (item.ok === false && typeof item.actionId === 'string' ? [{ id: item.actionId, refusal: item.refusal ?? ({ ok: false, error: 'unknown' } as Err) }] : [])),
  };
}

/** D215 point 9: at most this many further rows fill a card its row made taller; the ones that fit whole show. */
export const SUGGESTION_FILL_ROWS = 10;

export type SuggestionsLoad =
  | { state: 'loading' }
  | { state: 'error'; denied: boolean }
  /**
   * `batchMode`: the workspace's `attention.approval_batch_mode` as the same read answers it (D261). `pendenzen`: the
   * Pendenzen items of the card's groups that are no Vorschlag (D261 fix 1: a proposed Mahnlauf, a MWST-Periode step).
   */
  | { state: 'ready'; items: VorschlagItem[]; batchMode?: 'tick' | 'single' | 'all_with_confirm'; pendenzen?: AttentionItem[] };

/**
 * The open suggestions of the workspace on screen, read once and again whenever anything announces an
 * attention change (an act here, in Pendenzen or on /agent). A refresh is quiet: the rows stay until the
 * next answer lands. An answer that started under another workspace is dropped (D153).
 */
export function useSuggestions(workspaceId: string | null): [SuggestionsLoad, () => void] {
  const client = useClient();
  const [load, setLoad] = useState<SuggestionsLoad>({ state: 'loading' });
  const active = useRef(workspaceId);
  active.current = workspaceId;
  const seq = useRef(0);

  const read = useCallback(async () => {
    if (workspaceId === null) return;
    const ws = workspaceId;
    seq.current += 1;
    const mine = seq.current;
    const res = await client.call('list_drafted_actions', { workspaceId: ws, status: 'pending' });
    if (active.current !== ws || seq.current !== mine) return;
    if (isErr(res.body)) {
      setLoad({ state: 'error', denied: res.body.error === 'permission_denied' });
      return;
    }
    const answer = parseVorschlaege(res.body);
    // D261 fix 1: the proposed Mahnläufe and the due MWST-Periode steps, read from their own Pendenzen queues. A queue
    // the person may not read, or one that fails, adds nothing: the Vorschläge stand on their own read.
    const pendenzen: AttentionItem[] = [];
    for (const queueId of CARD_PENDENZ_QUEUES) {
      try {
        const q = await client.call('attention_list', { workspaceId: ws, queueId, limit: 50 });
        if (isErr(q.body)) continue;
        const raw = (q.body as { items?: unknown }).items;
        for (const one of Array.isArray(raw) ? raw : []) {
          const item = parseItem(one);
          if (item !== null && kindOfPendenz(item) !== null) pendenzen.push(item);
        }
      } catch {
        // Nothing extra: the card still shows its Vorschläge.
      }
    }
    if (active.current !== ws || seq.current !== mine) return;
    // r-home-row (12.12.2026): a MWST period is ONE line, however many of its checklist steps are due.
    setLoad({ state: 'ready', items: answer.items.filter((item) => item.status === 'pending'), batchMode: answer.batchMode, pendenzen: oneVatRowPerPeriod(pendenzen) });
  }, [client, workspaceId]);

  useEffect(() => {
    setLoad({ state: 'loading' });
    void read();
  }, [read]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onChange = () => void read();
    window.addEventListener(ATTENTION_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(ATTENTION_CHANGED_EVENT, onChange);
  }, [read]);

  return [load, useCallback(() => void read(), [read])];
}

type Verb = 'approve_drafted_action' | 'reject_drafted_action';

/** What the card says about the last rule the one click tried to save. */
type RuleNote =
  | { kind: 'saved'; standardId: string }
  | { kind: 'unchanged' | 'replaced' | 'undone' }
  | { kind: 'failed'; plan: RulePlan; refusal: Err; reconfirm?: RulePlan }
  | { kind: 'undoFailed'; refusal: Err };

/** The counterparty a bank booking names, for the rule confirm. */
function counterpartyOf(item: VorschlagItem): string {
  return item.lineFacts?.counterparty ?? (typeof item.payload.text === 'string' ? item.payload.text : '');
}

/** D261: each group's glyph beside its name (its words are the name itself). */
const GROUP_GLYPHS: Readonly<Record<SuggestionKind, (props: GlyphProps) => ReactNode>> = {
  out: CashOutGlyph,
  in: CashInGlyph,
  po: PayoutGlyph,
  doc: VOCABULARY.attach.glyph,
  dun: KIND_GLYPHS.note,
  vat: PercentGlyph,
  other: AgentMarkGlyph,
};

/** D261 fix 1: one row of a group, a Vorschlag or a Pendenz that is none (a proposed Mahnlauf, a MWST-Periode step). */
type CardRow = { v: VorschlagItem } | { p: AttentionItem };
const pendenzKey = (p: AttentionItem) => `${p.queueId}:${p.entityId}`;
const cardRowKey = (row: CardRow) => ('v' in row ? row.v.actionId : pendenzKey(row.p));

/** `busy` while a batch runs: every single act of the card waits on it, as the batch waits on them. */
const BATCH_BUSY = '__batch__';

/** D261: the 1920 screen, where `overview.suggestion_rows = fill` shows 10 rows a group (the mockup's `x`). */
function useWideScreen(): boolean {
  const query = `(min-width: ${WIDE_SCREEN_PX}px)`;
  const read = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
  const [wide, setWide] = useState(read);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const list = window.matchMedia(query);
    const on = () => setWide(list.matches);
    on();
    list.addEventListener?.('change', on);
    return () => list.removeEventListener?.('change', on);
  }, [query]);
  return wide;
}

/** D261: one group's rows, its own list, so Arrive and leave plays inside each group (as Pendenzen's sections). */
function GroupRows({ items, label, render, rowActions, openLine }: { items: readonly CardRow[]; label: string; render: (row: CardRow) => ReactNode; rowActions: string; openLine: string }) {
  const ref = useRef<HTMLUListElement | null>(null);
  useArriveLeave(ref, items.map(cardRowKey));
  return (
    <ul className="uebersicht-sugg__list bz-sub" ref={ref} aria-label={label} data-row-actions={rowActions} data-open-line={openLine}>
      {items.map(render)}
    </ul>
  );
}

export function SuggestionsCard({
  load,
  reload,
  workspaceId,
  tools,
  frame = 'card',
  fill = false,
}: {
  load: SuggestionsLoad;
  reload: () => void;
  workspaceId: string;
  /** D215 point 9 (`overview.item_height = row_filled`): a card its row made taller shows further rows in the room. */
  fill?: boolean;
  /** D214 point 2 (`overview.suggestions_frame`): a card like every tile (the default), or D208's frameless look. */
  frame?: 'card' | 'none';
  /** D208 point 2: the card's own tools (Ausblenden, Grösse ändern, Mehr), square in its heading, shown on hover. */
  tools?: ReactNode;
}) {
  const { t, locale } = useI18n();
  const client = useClient();
  // D207: the chart is read as soon as the card is on the page, whatever the list holds, so a line never
  // waits on it (an empty-then-filled list read it late and said "Konto" meanwhile).
  const accountNames = useAccountNames(true);
  const autoRuleConfirm = useAutoRuleConfirm(workspaceId);
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  // The rule each asking row confirms, its slot read before anything was booked (critic D207 F3).
  const [asking, setAsking] = useState<ReadonlyMap<string, RulePlan>>(new Map());
  // Critic D208 (MEDIUM-1): an open line whose star met a rule it was not shown: asked by name, then committed again.
  // `slot` null: the D210 ask of `attention.auto_rule_confirm` before the open row's star, under the shown slot.
  const [lineAsk, setLineAsk] = useState<ReadonlyMap<string, { v: LineCommit; slot: { id: string; name: string } | null; replaces: string | null }>>(new Map());
  const dropLineAsk = (id: string) =>
    setLineAsk((cur) => {
      if (!cur.has(id)) return cur;
      const next = new Map(cur);
      next.delete(id);
      return next;
    });
  const [ruleNote, setRuleNote] = useState<RuleNote | null>(null);
  // Decided here and not yet gone from a fresh read: off the card at once.
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [refusals, setRefusals] = useState<ReadonlyMap<string, string>>(new Map());
  const active = useRef(workspaceId);
  active.current = workspaceId;
  const listRef = useRef<HTMLUListElement | null>(null);
  const settings = useAttentionSettings(workspaceId);
  // D214 point 3 (pick B): the row's action glyphs in their own column, dimmed at rest (`column`, the default),
  // over the date on hover (`over_date`), or in their own column on hover only (`column_hover`).
  const [rowActionsPref] = usePref<string>('attention.row_actions');
  const rowActions = rowActionsPref === 'over_date' || rowActionsPref === 'column_hover' ? rowActionsPref : 'column';
  const readyIds = load.state === 'ready' ? load.items.map((i) => i.actionId).join(',') : '';
  // D215 point 8: the card's line is the full Buchungszeile by default (`attention.open_line`), which reads more.
  const [openLinePref] = usePref<string>('attention.open_line');
  const [suggestionRowsPref] = usePref<string>('overview.suggestion_rows');
  const [openInPref] = usePref<string>('overview.open_in_card');
  // D261 (`overview.suggestions_layout`): grouped by kind (the default, pick A), or D219's one flat list.
  const [layoutPref] = usePref<string>('overview.suggestions_layout');
  const grouped = layoutPref !== 'flat';
  const canDecide = useCan('manage_agent_dial');
  const whoami = useCapabilities().whoami;
  const wide = useWideScreen();
  // D261 U6: the ticked Vorschläge (by action id), the folded groups, the groups shown whole, a batch's word per row.
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [folded, setFolded] = useState<ReadonlySet<SuggestionKind>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<SuggestionKind>>(new Set());
  const [batchStatus, setBatchStatus] = useState<ReadonlyMap<string, { tone: 'running' | 'error'; text: string }>>(new Map());
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Set in the same tick as the press, before any render: a second press while the first is out sends nothing.
  const batchLock = useRef(false);
  const groupIdBase = useId();
  const navigate = useNavigate();
  const openLineStyle = openLinePref === 'compact' ? 'compact' : 'full';
  const lineCtx = useLineContext(readyIds !== '', workspaceId, readyIds, openLineStyle === 'full');
  // D208 point 10: the bank line the last approval booked (Rückgängig reopens it), for attention.undo_seconds.
  const [undoLine, setUndoLine] = useState<string | null>(null);
  /** Pick u4: `group` = the Vorschläge the approval this very line reports ran. Its Rückgängig lives and dies with the line, so
   *  it can never take back something the line does not name; `attention.undo_seconds` = 0 means none. */
  const [lineNote, setLineNote] = useState<{ tone: 'success' | 'error' | 'info' | 'warn'; message: ReactNode; detail?: string; group?: readonly VorschlagItem[] } | null>(null);
  const undoBatch = lineNote?.group ?? [];
  const batchUndo = useSetting(workspaceId, 'attention.batch_undo') !== 'off';
  const lineKeys = useRef(new Map<string, LineKeys>());
  useEffect(() => {
    if (undoLine === null) return undefined;
    const timer = setTimeout(() => setUndoLine(null), settings.undoSeconds * 1000);
    return () => clearTimeout(timer);
  }, [undoLine, settings.undoSeconds]);

  // A workspace switch resets the card (D153).
  useEffect(() => {
    setBusy(null);
    setGone(new Set());
    setRefusals(new Map());
    setOpen(new Set());
    setAsking(new Map());
    setRuleNote(null);
    setUndoLine(null);
    setLineNote(null);
    setTicked(new Set());
    setFolded(new Set());
    setExpanded(new Set());
    setBatchStatus(new Map());
    setConfirmOpen(false);
  }, [workspaceId]);

  const items = load.state === 'ready' ? load.items.filter((item) => !gone.has(item.actionId)) : [];
  // D261 fix 1: the Mahnläufe and MWST-Periode steps in their groups (grouped only: the flat list stays the Vorschläge).
  const pendenzen = load.state === 'ready' && grouped ? (load.pendenzen ?? []).filter((p) => !gone.has(pendenzKey(p))) : [];
  const [issueRun, setIssueRun] = useState<AttentionItem | null>(null);
  // D219: `overview.suggestion_rows`: by room (5, and up to 10 more where the row makes the card taller), or always
  // 5 or 10. `overview.open_in_card`: a row opens below itself in the card, or on Pendenzen at that row.
  const rowCount = suggestionRowsPref === '10' ? 10 : SUGGESTION_ROWS;
  // D261: grouped, the rows are drawn per group below; `shown` and `further` are the flat list's alone.
  const shown = grouped ? [] : items.slice(0, rowCount);
  const further = !grouped && fill && suggestionRowsPref !== '5' && suggestionRowsPref !== '10' ? items.slice(rowCount, rowCount + SUGGESTION_FILL_ROWS) : [];

  // D261: each row's facts once (the row draws them, the group sums and the selection's money read them).
  const factsOf = (item: VorschlagItem): RowFacts => cardFacts(t, item, { ...rowFacts(t, locale, item, accountNames), certainty: null }, lineCtx.rules, accountNames);
  const facts = new Map(items.map((item) => [item.actionId, factsOf(item)]));
  const factsFor = (item: VorschlagItem): RowFacts => facts.get(item.actionId) ?? factsOf(item);
  // D261 fix 1: a bank line booked only to MWST accounts (an Einfuhrsteuer, the ESTV) is a MWST matter.
  const numberOf = (id: string): string | null => lineCtx.chart.find((a) => a.id === id || a.number === id)?.number ?? (accountNames.get(id) ?? '').split(' ')[0] ?? null;
  const vatBookingOf = (item: VorschlagItem): boolean => {
    const legs = draftLegs(item);
    return legs !== null && legs.length > 0 && legs.every((l) => isVatAccountNumber(numberOf(l.accountId)));
  };
  const kindOfItem = (item: VorschlagItem): SuggestionKind => kindOf(item, factsFor(item).direction, vatBookingOf(item));
  const decideCtx: DecideContext = { batchMode: load.state === 'ready' ? (load.batchMode ?? 'tick') : 'tick', canDecide, actor: whoami?.actor ?? null };
  const canTick = (item: VorschlagItem) => grouped && selectable(item, decideCtx);
  // A tick on a row that left (decided here, elsewhere, or no longer tickable) drops out.
  const tickableIds = items.filter(canTick).map((item) => item.actionId).join(',');
  useEffect(() => {
    const present = new Set(tickableIds === '' ? [] : tickableIds.split(','));
    setTicked((current) => {
      const next = new Set([...current].filter((id) => present.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [tickableIds]);
  const tickedItems = items.filter((item) => ticked.has(item.actionId) && canTick(item));
  const toApprove = tickedItems.filter((item) => batchApprovable(item, decideCtx));
  const toReject = tickedItems.filter((item) => batchRejectable(item, decideCtx));
  const amountsOf = (rows: readonly VorschlagItem[]) =>
    rows.map((item) => {
      const f = factsFor(item);
      return f.amountMinor === null ? { currency: f.currency } : { amountMinor: f.amountMinor, currency: f.currency };
    });
  /** What approving these books, never a set-aside or an ignored line, for a sum per currency. */
  const amountsOfPosted = (rows: readonly VorschlagItem[]) =>
    rows.filter(postsEntry).map((item) => ({ amountMinor: factsFor(item).amountMinor, currency: factsFor(item).currency }));
  /** At most three names, then how many more. */
  const namesOf = (rows: readonly VorschlagItem[]): string => {
    // In the order the card lists them, so the eye finds the same first name.
    const listed = newestFirst([...rows], (item) => bookDayOf(businessDate(item) ?? item.createdAt), (item) => factsFor(item).subject);
    const names = listed.slice(0, NAMES_SHOWN).map((item) => factsFor(item).subject);
    return rows.length > NAMES_SHOWN ? t('dashboard.suggestions.batch.more', { names: names.join(', '), count: rows.length - NAMES_SHOWN }) : names.join(', ');
  };
  useArriveLeave(listRef, shown.map((item) => item.actionId));
  // D216 Z1: the further rows' region (size-contained) takes the main grid's columns, while it is bound.
  const cardRef = useRef<HTMLElement | null>(null);
  const cardNarrow = useNarrowBox(cardRef);
  // On the phone the actions sit on the row's second line (the card's phone template), so the width only counts wide.
  // D261 fix 4: the grouped card has the mockup's three icons (Ablehnen, Freigeben, Mehr); its star is an entry of Mehr.
  // `overview.suggestions_layout = flat` keeps the earlier line, whose star takes the fourth icon's width like Pendenzen.
  const [ruleSavePref, , ruleSaveMeta] = usePref<string>('lines.rule_save');
  const actsWidth = !grouped && (ruleSavePref === 'star' || ruleSaveMeta.isDefault) ? 124 : 92;
  // D271: the further rows' own grid names the receipt track too, for the moment it stops copying the main grid's.
  const receiptOn = useReceiptColumn(true);
  useBzColumnsFrom(cardRef, '.uebersicht-sugg__grid', '.uebersicht-sugg__further', further.length > 0 && !further.some((item) => open.has(item.actionId)), `${shown.length}:${further.length}`);
  const showSkeleton = useSkeletonHold(load.state === 'loading');

  const { ask: askFirst, dialog: approvalQuestion } = useApprovalQuestion();
  /** One decision; `withRule` is the D207 one click: the rule is saved only once the booking landed. */
  const decide = useCallback(
    async function decide(item: VorschlagItem, verb: Verb, plan: RulePlan | null = null, seen?: ApprovalSeen): Promise<void> {
      if (busy !== null) return;
      const ws = workspaceId;
      setBusy(item.actionId);
      if (verb === 'approve_drafted_action') setRuleNote(null);
      const res = await client.call(verb, { workspaceId: ws, actionId: item.actionId, ...seen });
      if (active.current !== ws) return;
      if (isErr(res.body)) {
        setBusy(null);
        // More than the customer has with you, or the last backup: the same approval again with what the person saw.
        if (verb === 'approve_drafted_action' && askFirst(res.body, (seen) => void decide(item, verb, plan, seen))) return;
        const reason = refusalText(t, res.body);
        setRefusals((m) => new Map(m).set(item.actionId, reason));
        if (res.body.error === 'vorschlag_stale') reload();
        return;
      }
      if (plan !== null) {
        const outcome: RuleOutcome = await saveRuleFromBooking(client, ws, plan);
        if (active.current !== ws) return;
        setRuleNote(outcome.kind === 'failed' ? { kind: 'failed', plan, refusal: outcome.refusal } : outcome);
      }
      setBusy(null);
      setRefusals((m) => {
        const next = new Map(m);
        next.delete(item.actionId);
        return next;
      });
      setGone((s) => new Set(s).add(item.actionId));
      if (verb === 'approve_drafted_action' && plan === null && item.actionTool === 'book_bank_line' && typeof item.payload.bankTxnId === 'string') {
        setUndoLine(item.payload.bankTxnId);
        setLineNote({ tone: 'success', message: t('attention.act.done.approve') });
      }
      const noFile = noFileWords(t, res.body);
      if (noFile !== null) setLineNote({ tone: 'warn', message: noFile });
      announceAttentionChanged();
    },
    [askFirst, busy, client, reload, t, workspaceId],
  );

  /**
   * D261 U6: the one press of the head's Freigeben (n) or Ablehnen (n): ONE call of the batch verb, exactly as
   * Pendenzen's SelectionDock sends it (`approve_drafted_actions` / `reject_drafted_actions`), never a loop of single
   * calls and never a posting path of its own. It sends the ticked rows that pass (Freigeben: only what the batch may
   * approve), each id once; the engine runs every id as its own `approve_drafted_action` / `reject_drafted_action`.
   * What went through leaves; what was refused stays ticked with its cause in its row; a refused call leaves all.
   */
  const runBatch = async (verb: 'approve_drafted_actions' | 'reject_drafted_actions') => {
    if (batchLock.current || busy !== null) return;
    const approve = verb === 'approve_drafted_actions';
    const ids = idsToSend(items, ticked, (item) => canTick(item) && (approve ? batchApprovable(item, decideCtx) : batchRejectable(item, decideCtx)));
    if (ids.length === 0) return;
    batchLock.current = true;
    const ws = workspaceId;
    setBusy(BATCH_BUSY);
    setConfirmOpen(false);
    setLineNote(null);
    setUndoLine(null);
    // Ticked, and nothing of it goes along: the confirming line names them, because their tick leaves with the act.
    const stays = approve ? tickedItems.filter((item) => !ids.includes(item.actionId)) : [];
    const runningText = t(approve ? 'attention.batch.running' : 'attention.batch.rejecting');
    setBatchStatus(new Map(ids.map((id) => [id, { tone: 'running' as const, text: runningText }])));
    let body: Awaited<ReturnType<typeof client.call>>['body'];
    try {
      body = (await client.call(verb, { workspaceId: ws, ids })).body;
    } catch {
      body = { ok: false, error: 'network' } as Err;
    }
    if (active.current !== ws) {
      batchLock.current = false;
      return;
    }
    if (isErr(body)) {
      // The whole call refused (a setting, a missing right): nothing ran, every row and the selection stay.
      batchLock.current = false;
      setBusy(null);
      setBatchStatus(new Map());
      setLineNote({ tone: 'error', message: refusalText(t, body) });
      return;
    }
    const { done, failed } = parseBatchAnswer(body, ids);
    setBatchStatus(new Map(failed.map((f) => [f.id, { tone: 'error' as const, text: f.refusal.error === 'vorschlag_stale' && f.refusal.reason !== 'no_pin' ? t('attention.vorschlag.staleShort') : refusalText(t, f.refusal) }])));
    setTicked(new Set(failed.map((f) => f.id)));
    setGone((g) => new Set([...g, ...done]));
    const word = approve ? 'done' : 'rejected';
    const doneItems = items.filter((item) => done.includes(item.actionId));
    if (approve && batchUndo && doneItems.length > 0) {
      const booked = groupSums(amountsOfPosted(doneItems));
      const bankOnly = stays.every((item) => ['out', 'in'].includes(kindOfItem(item)));
      const said = [
        failed.length === 0 ? '' : t('dashboard.suggestions.batch.failed', { count: failed.length, names: namesOf(items.filter((item) => failed.some((f) => f.id === item.actionId))) }),
        stays.length === 0 ? '' : t(`dashboard.suggestions.batch.${bankOnly ? 'staysBank' : 'stays'}.${stays.length === 1 ? 'one' : 'other'}`, { count: stays.length, names: namesOf(stays) }),
      ].filter((x) => x !== '');
      setLineNote({
        tone: failed.length === 0 ? 'success' : 'warn',
        message: (
          <>
            {t('dashboard.suggestions.batch.done', { count: doneItems.length, names: namesOf(doneItems) })}{' '}
            {booked.map((s) => (
              <SignedAmount key={s.currency} minor={s.minor} currency={s.currency} className="uebersicht-sugg__donesum" />
            ))}
          </>
        ),
        ...(said.length > 0 ? { detail: said.join(' ') } : {}),
        group: doneItems,
      });
    } else
      setLineNote({
        tone: failed.length === 0 ? 'success' : 'warn',
        message: failed.length === 0 ? t(`attention.batch.${word}All`, { count: done.length }) : t(`attention.batch.${word}Some`, { ok: done.length, refused: failed.length }),
      });
    batchLock.current = false;
    setBusy(null);
    if (done.length > 0) announceAttentionChanged();
  };

  /** Pick u4: every booking of the group approval goes back by its own reversal, and the same proposals wait again. */
  const undoGroup = async () => {
    if (undoBatch.length === 0 || busy !== null) return;
    const ws = workspaceId;
    const back = undoBatch;
    setBusy(BATCH_BUSY);
    let body: Awaited<ReturnType<typeof client.call>>['body'];
    try {
      body = (await client.call('undo_bookings', { workspaceId: ws, actionIds: back.map((item) => item.actionId) })).body;
    } catch {
      body = { ok: false, error: 'network' } as Err;
    }
    if (active.current !== ws) return;
    setBusy(null);
    if (isErr(body)) {
      // Nothing went back: the group can be taken back again from this line.
      setLineNote({ tone: 'error', message: refusalText(t, body), group: back });
      return;
    }
    const { undone, waiting, kept } = parseUndo(body);
    setLineNote({
      tone: kept.length === 0 ? 'info' : 'warn',
      message: waiting === undone ? t(`dashboard.suggestions.batch.undone.${undone === 1 ? 'one' : 'other'}`, { count: undone }) : t('dashboard.suggestions.batch.undoneSome', { count: undone, waiting }),
      ...(kept.length > 0
        ? {
            group: back.filter((item) => kept.some((k) => k.id === item.actionId)),
            detail: kept.map((k) => `${namesOf(back.filter((item) => item.actionId === k.id))}: ${refusalText(t, k.refusal)}`).join(' '),
          }
        : {}),
    });
    announceAttentionChanged();
  };

  /** D208 point 4: the open line's commit (unchanged and no star: the plain Freigeben). */
  const commitLine = async (item: VorschlagItem, v: LineCommit, rule: RuleInfo | null, shown: ShownSlot | { known: true; id: string | null }) => {
    if (busy !== null) return;
    if (!v.changed && !v.star && v.target === undefined) {
      void decide(item, 'approve_drafted_action');
      return;
    }
    const ws = workspaceId;
    setBusy(item.actionId);
    setRuleNote(null);
    const bankTxnId = typeof item.payload.bankTxnId === 'string' ? item.payload.bankTxnId : null;
    const pin = !shown.known ? null : 'id' in shown ? shown.id : (shown.rule?.id ?? null);
    const keys = lineKeysFor(lineKeys.current, item.actionId, bankTxnId, v, pin, newRuleKey);
    const out = await commitOpenLine(client, ws, item, v, rule, shown, keys, t);
    if (active.current !== ws) return;
    setBusy(null);
    if (out.kind === 'reconfirm') {
      setLineAsk((cur) => new Map(cur).set(item.actionId, { v, slot: out.slot, replaces: out.slot.name }));
      return;
    }
    if (out.kind === 'refused') {
      setRefusals((m) => new Map(m).set(item.actionId, out.refusal.error === 'slot_unread' ? t('attention.autoRule.slotUnread') : refusalText(t, out.refusal)));
      if (out.refusal.error === 'vorschlag_stale') reload();
      return;
    }
    lineKeys.current.delete(item.actionId);
    const r = out.rule;
    if (r !== null && r.kind === 'saved') setRuleNote({ kind: 'saved', standardId: r.standardId });
    else {
      // D216 W3/F4: a payout line booked another way than its breakdown leaves the payout's events open: said here.
      const leftOpen = out.leftOpen === null ? null : leftOpenWords(t, out.leftOpen);
      const said =
          r === null
            ? t(v.target?.kind === 'ignore' ? 'attention.line.done.ignored' : v.target?.kind === 'existing_entry' ? 'attention.line.done.matched' : v.changed ? 'attention.line.done.booked' : 'attention.act.done.approve')
            : r.kind === 'failed'
              ? t('attention.autoRule.failed', { reason: ruleRefusalText(t, r.refusal) })
              : r.kind === 'noted'
                ? t('attention.line.done.noted')
                : t(`attention.autoRule.${r.kind}`);
      setLineNote({ tone: r?.kind === 'failed' || leftOpen !== null ? 'warn' : 'success', message: leftOpen === null ? said : `${said} ${leftOpen}` });
      if (out.booked) setUndoLine(out.bankTxnId);
    }
    setGone((g) => new Set(g).add(item.actionId));
    announceAttentionChanged();
  };

  /** Rückgängig of the booking: the line is reopened (a reversal, never an edit). */
  const undoBooked = async () => {
    if (undoLine === null || busy !== null) return;
    const ws = workspaceId;
    const bankTxnId = undoLine;
    setBusy(bankTxnId);
    const res = await client.call('reopen_bank_line', { workspaceId: ws, bankTxnId, idempotencyKey: `d208-undo:${bankTxnId}:${crypto.randomUUID()}` });
    if (active.current !== ws) return;
    setBusy(null);
    setUndoLine(null);
    setLineNote(isErr(res.body) ? { tone: 'error', message: refusalText(t, res.body) } : { tone: 'info', message: t('attention.line.undone') });
    announceAttentionChanged();
  };

  /** The retry of a rule that did not save: the booking stands, only the rule is tried again. */
  const retryRule = async (plan: RulePlan, refusal: Err | null = null) => {
    if (busy !== null) return;
    const ws = workspaceId;
    setBusy(plan.bankTxnId);
    if (refusal !== null && refusal.error === 'rule_slot_changed') {
      // The same pin would refuse forever: read the slot again; the person confirms what stands there now.
      const again = await repinAfterSlotChange(client, ws, plan, t);
      if (active.current !== ws) return;
      setBusy(null);
      setRuleNote(again === null ? { kind: 'failed', plan, refusal: { ok: false, error: 'slot_unread' } } : { kind: 'failed', plan, refusal, reconfirm: again });
      return;
    }
    // The same approved legs, never a re-read of the booking (critic D207 F1).
    const outcome = await saveRuleFromBooking(client, ws, plan);
    if (active.current !== ws) return;
    setBusy(null);
    setRuleNote(outcome.kind === 'failed' ? { kind: 'failed', plan, refusal: outcome.refusal } : outcome);
  };

  /** Rückgängig: the rule this click saved goes; the booking stays. */
  const undoRule = async (standardId: string) => {
    if (busy !== null) return;
    const ws = workspaceId;
    setBusy(standardId);
    const refusal = await clearSavedRule(client, ws, standardId);
    if (active.current !== ws) return;
    setBusy(null);
    setRuleNote(refusal === null ? { kind: 'undone' } : { kind: 'undoFailed', refusal });
  };

  const ask = (id: string, plan: RulePlan | null) =>
    setAsking((cur) => {
      const next = new Map(cur);
      if (plan === null) next.delete(id);
      else next.set(id, plan);
      return next;
    });

  /** The third icon: the slot first; a rule standing there is always confirmed by name (F3), else the setting (F2). */
  const startAutomate = async (item: VorschlagItem, plan: RulePlan) => {
    if (busy !== null) return;
    const ws = workspaceId;
    setBusy(item.actionId);
    const slot = await readRuleSlot(client, ws, plan.bankTxnId, t, plan.payout);
    if (active.current !== ws) return;
    setBusy(null);
    if (!slot.ok) {
      setRefusals((m) => new Map(m).set(item.actionId, t('attention.autoRule.slotUnread')));
      return;
    }
    const pinned: RulePlan = { ...plan, expectSlotStandardId: slot.existing?.id ?? null, replaces: slot.existing?.name ?? null, idempotencyKey: newRuleKey(plan.bankTxnId) };
    if (autoRuleConfirm !== 'never' || slot.existing !== null) {
      setOpen((cur) => toggle(cur, item.actionId, true));
      ask(item.actionId, pinned);
    } else void decide(item, 'approve_drafted_action', pinned);
  };

  const toggle = (set: ReadonlySet<string>, id: string, on: boolean): ReadonlySet<string> => {
    const next = new Set(set);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  };

  const ruleLine = (() => {
    if (ruleNote === null) return null;
    const dismiss = { onDismiss: () => setRuleNote(null), dismissLabel: t('attention.act.dismissFeedback') };
    switch (ruleNote.kind) {
      case 'saved':
        return (
          <ActionFeedback tone="success" message={t('attention.autoRule.done')} {...dismiss}>
            {settings.undoSeconds > 0 && (
              <button type="button" className="btn btn--ghost btn--sm" disabled={busy !== null} onClick={() => void undoRule(ruleNote.standardId)}>
                {t('attention.autoRule.undo')}
              </button>
            )}
          </ActionFeedback>
        );
      case 'failed':
        return (
          <ActionFeedback tone="warn" message={t('attention.autoRule.failed', { reason: ruleRefusalText(t, ruleNote.refusal) })} {...dismiss}>
            {ruleNote.reconfirm === undefined ? (
              <button type="button" className="btn btn--ghost btn--sm" disabled={busy !== null} onClick={() => void retryRule(ruleNote.plan, ruleNote.refusal)}>
                {t('attention.autoRule.retry')}
              </button>
            ) : (
              <RuleConfirm
                counterparty={ruleNote.plan.counterparty}
                accounts={planAccountsWords(t, ruleNote.reconfirm, accountNames)}
                payout={ruleNote.reconfirm.payout?.processor ?? null}
                replaces={ruleNote.reconfirm.replaces}
                busy={busy !== null}
                onConfirm={() => void retryRule(ruleNote.reconfirm as RulePlan)}
                onCancel={() => setRuleNote({ kind: 'failed', plan: ruleNote.plan, refusal: ruleNote.refusal })}
              />
            )}
          </ActionFeedback>
        );
      case 'undoFailed':
        return <ActionFeedback tone="error" message={t('attention.autoRule.undoFailed', { reason: ruleRefusalText(t, ruleNote.refusal) })} {...dismiss} />;
      default:
        return <ActionFeedback tone={ruleNote.kind === 'undone' ? 'info' : 'success'} message={t(`attention.autoRule.${ruleNote.kind}`)} {...dismiss} />;
    }
  })();

  const lineLine =
    lineNote === null ? null : (
      <ActionFeedback
        tone={lineNote.tone}
        message={lineNote.message}
        detail={lineNote.detail}
        onDismiss={() => {
          setLineNote(null);
          setUndoLine(null);
        }}
        dismissLabel={t('attention.act.dismissFeedback')}
        act={
          undoBatch.length > 0 && settings.undoSeconds > 0 ? (
            <button type="button" className="btn btn--secondary btn--sm" data-batch-undo="" disabled={busy !== null} onClick={() => void undoGroup()}>
              <UndoGlyph size={16} aria-hidden="true" />
              {t('attention.autoRule.undo')}
            </button>
          ) : undefined
        }
      >
        {undoLine !== null && settings.undoSeconds > 0 && (
          <button type="button" className="btn btn--ghost btn--sm" disabled={busy !== null} onClick={() => void undoBooked()}>
            {t('attention.autoRule.undo')}
          </button>
        )}
      </ActionFeedback>
    );

  /** D261: a row's tick (never pre-ticked, D152 rule 5); locked while a batch runs. */
  const tickBox = (item: VorschlagItem, facts: RowFacts): ReactNode => (
    <label className="check-cell">
      <input
        type="checkbox"
        data-batch-row=""
        aria-label={t('attention.batch.selectRow', { title: facts.subject })}
        checked={ticked.has(item.actionId)}
        disabled={busy === BATCH_BUSY}
        onChange={(e) => {
          const on = e.target.checked;
          setTicked((current) => {
            const next = new Set(current);
            if (on) next.add(item.actionId);
            else next.delete(item.actionId);
            return next;
          });
        }}
      />
    </label>
  );

  /** One Vorschlag row (D214 point 3: one column template for every row). */
  const renderRow = (item: VorschlagItem): ReactNode => {
          const plan = rulePlanOf(item, counterpartyOf(item));
          const canAutomate = plan !== null;
          const pinned = asking.get(item.actionId) ?? null;
          const refusal = refusals.get(item.actionId) ?? null;
          // D214 U6, U7: the account Pendenzen names and a VAT row's period (`suggestionFacts.ts`).
          const facts = factsFor(item);
          const source = sourceOf(item, lineCtx);
          const bankTxnId = typeof item.payload.bankTxnId === 'string' ? item.payload.bankTxnId : null;
          const booking = item.actionTool === 'book_bank_line' && bankTxnId !== null;
          const leg = booking ? editableLeg(item) : null;
          // A text rule that proposed the line is the one the star adapts (critic D208, 6).
          // Critic D215 M1: a changed draft is credited to no rule (the star adapts none, the line names none).
          const rule = item.changedSinceProposal === true ? null : source?.kind === 'rule' ? source.rule : booking ? textRuleOf(item, lineCtx) : null;
          const slotRule = booking && rule === null ? slotRuleOf(item, lineCtx) : null;
          const shownSlot = shownSlotOf(item, lineCtx);
          const draft = draftLegs(item);
          const keptSlot = rule === null && shownSlot.known && shownSlot.rule !== null && draft !== null && booksLike(shownSlot.rule, draft) ? shownSlot.rule : null;
          const lineAsking = lineAsk.get(item.actionId) ?? null;
          const openLine: OpenLineSpec =
            booking && bankTxnId !== null
              ? {
                  text: prefillText(item),
                  leg,
                  chart: lineCtx.chart,
                  taxCodes: lineCtx.taxCodes,
                  incoming: (item.lineFacts?.amountMinor ?? 0) > 0,
                  rule,
                  ruleNote: rule?.note ?? keptSlot?.note ?? null,
                  // Critic D215 F3: a rule-sourced line's new rule supersedes THAT rule: it is named, never replaced silently.
                  replaces: (rule ?? slotRule) === null ? null : ruleWords(t, (rule ?? slotRule) as RuleInfo),
                  starOffered: leg !== null,
                  lineHref: `/bank?line=${encodeURIComponent(bankTxnId)}`,
                  ruleHref: `/bank?${new URLSearchParams({ line: bankTxnId, rule: 'save' }).toString()}`,
                  bankTxnId,
                  context: lineCtx,
                  onEdit: () => dropLineAsk(item.actionId),
                  onCommit: (v) => {
                    // D210 (critic r1 MEDIUM-2, mirrored from Pendenzen): the open row's star is one click, so
                    // `attention.auto_rule_confirm` asks first, failing closed (anything but `never` asks).
                    if (v.star && autoRuleConfirm !== 'never') {
                      const named = plan?.payout != null ? null : (rule ?? slotRule);
                      setLineAsk((cur) => new Map(cur).set(item.actionId, { v, slot: null, replaces: named === null ? null : ruleWords(t, named) }));
                      return;
                    }
                    dropLineAsk(item.actionId);
                    void commitLine(item, v, rule, shownSlot);
                  },
                }
              : {
                  text: null,
                  leg: null,
                  chart: [],
                  taxCodes: [],
                  incoming: false,
                  rule: null,
                  starOffered: false,
                  lineHref: recordRouteOf(item),
                  ruleHref: null,
                  bankTxnId: null,
                  readback: readbackRows(t, locale, item, { accountNames, omit: ['text'] })
                    .filter((r) => r.key !== '__proposed' && !r.key.startsWith('__departs'))
                    .map((r) => r.value)
                    .filter((x): x is string => typeof x === 'string' && x !== '')
                    .join(' · '),
                  onCommit: (v) => void commitLine(item, v, null, { known: false }),
                };
          return (
            <li key={item.actionId} className="uebersicht-sugg__row bz-sub" data-arrive-key={item.actionId}>
              <PendenzLine
                // D261: the card opens the same picked line as Pendenzen and Bank (D212 point 5: one transaction line
                // everywhere), so the owner's "Zwei Zeilen" (`lines.open_layout`) reaches the card too.
                pilot
                // D261 fix 3: the mockup's one-line editor under the row, and the rule star in Mehr (no star column).
                card={grouped}
                action={item}
                facts={facts}
                source={source}
                hint={settings.rowHints === 'missing' && missingBeleg(item, lineCtx)}
                busy={busy !== null}
                status={refusal !== null ? { tone: 'error', text: refusal } : (batchStatus.get(item.actionId) ?? null)}
                {...(canTick(item) ? { box: tickBox(item, facts) } : {})}
                open={open.has(item.actionId)}
                onOpenChange={(on) => {
                  if (on && openInPref === 'pendenzen') {
                    navigate('/attention', { state: { from: '/overview', openRow: item.actionId } });
                    return;
                  }
                  setOpen((cur) => toggle(cur, item.actionId, on));
                  if (!on) ask(item.actionId, null);
                  if (!on) dropLineAsk(item.actionId);
                }}
                openLine={openLine}
                {...(lineAsking !== null
                  ? {
                      detailSlot: (
                        <RuleConfirm
                          counterparty={counterpartyOf(item)}
                          accounts={[lineAsking.v.accountId === null ? '' : (accountNames.get(lineAsking.v.accountId) ?? ''), lineAsking.v.taxCode ?? ''].filter((x) => x !== '').join(' ')}
                          payout={plan?.payout?.processor ?? null}
                          replaces={lineAsking.replaces}
                          busy={busy !== null}
                          onConfirm={() => {
                            dropLineAsk(item.actionId);
                            void commitLine(item, lineAsking.v, rule, lineAsking.slot === null ? shownSlot : { known: true, id: lineAsking.slot.id });
                          }}
                          onCancel={() => dropLineAsk(item.actionId)}
                        />
                      ),
                    }
                  : {})}
                onApprove={() => void decide(item, 'approve_drafted_action')}
                onReject={() => void decide(item, 'reject_drafted_action')}
                {...(canAutomate
                  ? {
                      onStar: () => {
                        if (plan !== null) void startAutomate(item, plan);
                      },
                      // D221: a payout's slot is its source's payout rule, read and named on the click.
                      starReplaces: slotRule === null || plan?.payout != null ? null : ruleWords(t, slotRule),
                    }
                  : {})}
                {...(lineAsking === null && canAutomate && pinned !== null
                  ? {
                      detailSlot: (
                        <RuleConfirm
                          counterparty={counterpartyOf(item)}
                          accounts={accountsPhrase(t, item, accountNames, false) ?? ''}
                          payout={pinned.payout?.processor ?? null}
                          replaces={pinned.replaces}
                          busy={busy !== null}
                          onConfirm={() => {
                            ask(item.actionId, null);
                            void decide(item, 'approve_drafted_action', pinned);
                          }}
                          onCancel={() => ask(item.actionId, null)}
                        />
                      ),
                    }
                  : {})}
              />
            </li>
          );
  };

  /** D261 fix 1: a Pendenz's way into its owning place (the Mahnlauf, the checklist run). */
  const openPendenz = (p: AttentionItem) => {
    if (isVatPeriodStep(p)) {
      const period = String(p.titleParams.period ?? '');
      navigate(period === '' ? '/mwst' : `/mwst?period=${encodeURIComponent(period)}`);
      return;
    }
    const qs = new URLSearchParams(p.deepLink.params).toString();
    navigate(qs === '' ? p.deepLink.route : `${p.deepLink.route}?${qs}`);
  };

  /** D261 fix 1: issuing a Mahnlauf books its fees, so its button only opens the confirm (as on Pendenzen). */
  const issueDunning = async (p: AttentionItem) => {
    const option = p.decisionOptions?.find((o) => o.verb === 'issue_dunning_run');
    if (option === undefined || busy !== null) return;
    const ws = workspaceId;
    const key = pendenzKey(p);
    setBusy(key);
    const res = await client.call('issue_dunning_run', { workspaceId: ws, ...option.input, ...(option.humanConfirm ? { confirmed: true } : {}) });
    if (active.current !== ws) return;
    setBusy(null);
    if (isErr(res.body)) {
      setRefusals((m) => new Map(m).set(key, refusalText(t, res.body as Err)));
      return;
    }
    setGone((g) => new Set(g).add(key));
    setLineNote({ tone: 'success', message: t('attention.act.done.issue') });
    announceAttentionChanged();
  };

  /**
   * D261 fix 1: a Pendenz that is no Vorschlag, on the same line as the rest of its group: the date it is due (or was
   * proposed), its title, its line in words, and its actions: a Mahnlauf is issued here after the confirm, a checklist
   * step opens its run (its act lives there). A click on the row opens its place.
   */
  const renderPendenz = (p: AttentionItem): ReactNode => {
    const key = pendenzKey(p);
    const issue = p.decisionOptions?.find((o) => o.verb === 'issue_dunning_run');
    const openOption = p.decisionOptions?.find((o) => o.role === 'link');
    const refusal = refusals.get(key) ?? null;
    if (isVatPeriodStep(p)) {
      const period = String(p.titleParams.period ?? '');
      const name = t('dashboard.vatRow.title', { period: vatPeriodName(period) });
      // The statutory date (the payment's, and the one interest runs from); an extension shows beside it.
      const due = typeof p.titleParams.vatDueDate === 'string' ? p.titleParams.vatDueDate : (p.dueAt ?? bookDayOf(p.since)).slice(0, 10);
      return [
        <li key={key} className="uebersicht-sugg__row bz-sub" data-arrive-key={key} data-pendenz={p.queueId} data-vat-period={period}>
          <BzLine
            listItem={false}
            id={key}
            open={false}
            onToggle={() => openPendenz(p)}
            date={bzListDate(due)}
            party={name}
            text=""
            books={{ words: '', source: null }}
            amountMinor={p.amountMinor ?? null}
            currency={p.currency ?? 'CHF'}
            ariaLabel={name}
            state={<VatDueMarks item={p} />}
            acts={<IconButton icon="open" small name={t('dashboard.vatRow.open')} context={name} onClick={() => openPendenz(p)} />}
          />
        </li>,
        // D272: the agent row, only when Vorschläge already exist for the period's open bank lines.
        <VatAgentRow
          key={`${key}:agent`}
          period={period}
          items={vatPeriodVorschlaege(items, period)}
          accountsOf={(item) => accountsPhrase(t, item, accountNames, false) ?? ''}
        />,
      ];
    }
    const title = itemTitle(t, p);
    return (
      <li key={key} className="uebersicht-sugg__row bz-sub" data-arrive-key={key} data-pendenz={p.queueId}>
        <BzLine
          listItem={false}
          id={key}
          open={false}
          onToggle={() => openPendenz(p)}
          date={bzListDate((p.dueAt ?? bookDayOf(p.since)).slice(0, 10))}
          party={title}
          text={itemSubtitle(t, p) ?? ''}
          books={{ words: '', source: null }}
          amountMinor={p.amountMinor ?? null}
          currency={p.currency ?? 'CHF'}
          ariaLabel={title}
          state={refusal !== null ? <Status kind="warn" label={refusal} /> : null}
          acts={
            <>
              {openOption !== undefined && <IconButton icon="open" small name={t(openOption.labelKey)} context="" onClick={() => openPendenz(p)} />}
              {issue !== undefined && canDecide && (
                <IconButton icon="approve" small className="pl-approve" name={t(issue.labelKey)} context="" aria-disabled={busy !== null ? true : undefined} onClick={() => {
                  if (busy === null) setIssueRun(p);
                }} />
              )}
            </>
          }
        />
      </li>
    );
  };

  /**
   * D261 U1, U4, U6: the grouped list. ONE grid for the card (`BzGrid` with its box column), each group a subgrid: its
   * head (the group's tick, the fold with its glyph, name and count, its sum per currency), its rows (at most
   * `rowsPerGroup`), then "Weitere n". A folded group keeps its ticks: the head's bar still counts them.
   */
  const groupedBody = () => {
    const rows: CardRow[] = newestFirst<CardRow>(
      [...items.map((v) => ({ v })), ...pendenzen.map((p) => ({ p }))],
      (row) => ('v' in row ? bookDayOf(businessDate(row.v) ?? row.v.createdAt) : (row.p.dueAt ?? bookDayOf(row.p.since)).slice(0, 10) || null),
      (row) => ('v' in row ? factsFor(row.v).subject : itemTitle(t, row.p)),
    );
    const groups = groupSuggestions(rows, (row) => ('v' in row ? kindOfItem(row.v) : (kindOfPendenz(row.p) ?? 'other')));
    const perGroup = rowsPerGroup(suggestionRowsPref, wide, cardNarrow);
    return (
      <BzGrid box receipt role={null} className="uebersicht-sugg__grid uebersicht-sugg__grid--grouped" spareDefault="text" actsWidth={actsWidth} selecting={ticked.size > 0}>
        {groups.map((g) => {
          const name = t(`dashboard.suggestions.group.${g.kind}`);
          const headId = `${groupIdBase}-${g.kind}`;
          const open = !folded.has(g.kind);
          const show = expanded.has(g.kind) ? g.items : g.items.slice(0, perGroup);
          const hidden = g.items.length - show.length;
          // The group's tick takes every tickable row of the group, shown or behind "Weitere n" (the mockup).
          const pickable = g.items.flatMap((row) => ('v' in row && canTick(row.v) ? [row.v] : []));
          const allTicked = pickable.length > 0 && pickable.every((item) => ticked.has(item.actionId));
          const someTicked = !allTicked && pickable.some((item) => ticked.has(item.actionId));
          const Glyph = GROUP_GLYPHS[g.kind];
          const sums = groupSums(g.items.map((row) => ('v' in row ? factsFor(row.v) : { amountMinor: row.p.amountMinor ?? null, currency: row.p.currency ?? '' })));
          return (
            <section key={g.kind} className="uebersicht-sugg__group bz-sub" data-group={g.kind} aria-labelledby={headId}>
              <div className="uebersicht-sugg__ghead bz-sub">
                <span className="bz-c bz-c--box">
                  {pickable.length > 0 && (
                    <label className="check-cell">
                      <input
                        type="checkbox"
                        data-batch-group={g.kind}
                        aria-label={t('dashboard.suggestions.selectGroup', { count: pickable.length, group: name })}
                        checked={allTicked}
                        ref={(el) => {
                          if (el !== null) el.indeterminate = someTicked;
                        }}
                        disabled={busy === BATCH_BUSY}
                        onChange={(e) => {
                          const on = e.target.checked;
                          setTicked((current) => {
                            const next = new Set(current);
                            for (const item of pickable) {
                              if (on) next.add(item.actionId);
                              else next.delete(item.actionId);
                            }
                            return next;
                          });
                        }}
                      />
                    </label>
                  )}
                </span>
                <h3 className="uebersicht-sugg__gtitle" id={headId}>
                  <button
                    type="button"
                    className="uebersicht-sugg__gfold"
                    aria-expanded={open}
                    onClick={() =>
                      setFolded((cur) => {
                        const next = new Set(cur);
                        if (open) next.add(g.kind);
                        else next.delete(g.kind);
                        return next;
                      })
                    }
                  >
                    <ChevronRightGlyph size={16} className={open ? 'uebersicht-sugg__chev uebersicht-sugg__chev--open' : 'uebersicht-sugg__chev'} aria-hidden="true" />
                    <Glyph size={16} className="uebersicht-sugg__gglyph" aria-hidden="true" />
                    <span className="uebersicht-sugg__gname">{name}</span>
                    <span className="uebersicht-sugg__gcount t-num" aria-label={t('dashboard.suggestions.groupCount', { count: g.items.length })}>
                      {g.items.length}
                    </span>
                  </button>
                </h3>
                <span className="uebersicht-sugg__gsum" data-group-sum={g.kind}>
                  {sums.map((s) => (
                    <SignedAmount key={s.currency} minor={s.minor} currency={s.currency} className="uebersicht-sugg__gsum-one" />
                  ))}
                </span>
              </div>
              {open && <GroupRows items={show} label={name} render={(row) => ('v' in row ? renderRow(row.v) : renderPendenz(row.p))} rowActions={rowActions} openLine={openLineStyle} />}
              {open && hidden > 0 && (
                <div className="uebersicht-sugg__more bz-sub">
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm uebersicht-sugg__more-btn"
                    data-group-more={g.kind}
                    onClick={() => setExpanded((cur) => new Set(cur).add(g.kind))}
                  >
                    <ChevronDownGlyph size={16} aria-hidden="true" />
                    {t('dashboard.suggestions.more', { count: hidden })}
                  </button>
                </div>
              )}
            </section>
          );
        })}
      </BzGrid>
    );
  };

  /**
   * D261: Freigeben (n)'s tooltip says what does NOT go along (the mockup's words): the ticked rows the batch may not
   * approve, counted per group, "die erledigst du einzeln" (Mahnungen alone: "die sendest du einzeln").
   */
  const approveTip = (): string => {
    const approvable = new Set(toApprove.map((item) => item.actionId));
    const left = new Map<SuggestionKind, number>();
    for (const item of tickedItems) {
      if (approvable.has(item.actionId)) continue;
      const kind = kindOfItem(item);
      left.set(kind, (left.get(kind) ?? 0) + 1);
    }
    if (left.size === 0) return t('dashboard.suggestions.approveTip.all');
    const list = SUGGESTION_KINDS.filter((k) => left.has(k))
      .map((k) => {
        const n = left.get(k) ?? 0;
        return `${n} ${t(`dashboard.suggestions.unit.${k}.${n === 1 ? 'one' : 'other'}`)}`;
      })
      .join(', ');
    return t(left.size === 1 && left.has('dun') ? 'dashboard.suggestions.approveTip.withoutDunning' : 'dashboard.suggestions.approveTip.without', { list });
  };

  const count = load.state === 'ready' ? items.length + pendenzen.length : null;
  let body;
  if (load.state === 'loading') {
    body = showSkeleton ? <Skeleton rows={3} height={32} /> : <div className="uebersicht-widget__pending" aria-busy="true" />;
  } else if (load.state === 'error') {
    body = load.denied ? <PermissionDenied body={t('dashboard.suggestions.denied')} /> : <ErrorBanner context="read" message={t('dashboard.suggestions.error')} onRetry={reload} />;
  } else if (items.length === 0 && pendenzen.length === 0) {
    body = <Status kind="success" label={t('dashboard.suggestions.none')} className="uebersicht-sugg__none" />;
  } else if (grouped) {
    body = groupedBody();
  } else {
    body = (
      // D214 point 3, D216 Z1: ONE grid for the card's rows (`BzGrid`), every row a subgrid of it, so the dates and
      // amounts line up and each column is as wide as its longest entry; `attention.row_actions` still read below.
      <BzGrid receipt role={null} className="uebersicht-sugg__grid" actsWidth={actsWidth}>
        <ul className="uebersicht-sugg__list bz-sub" ref={listRef} aria-label={t('dashboard.suggestions.title')} data-row-actions={rowActions} data-open-line={openLineStyle}>
          {shown.map(renderRow)}
        </ul>
      </BzGrid>
    );
    // D215 point 9: the further rows, in the room a taller row gives the card; a row opened here lifts the
    // room's bound, so its editor is never cut. D216: the region is size-contained (it may not be a subgrid), so
    // it is a grid of its own on the main grid's columns (`useBzColumnsFrom`).
    if (further.length > 0) {
      body = (
        <BzLookScope narrow={cardNarrow} receipt>
          {body}
          <Fill as="ul" align="start" open={further.some((item) => open.has(item.actionId))} className="uebersicht-sugg__list uebersicht-sugg__further bz-grid" data={{ 'data-row-actions': rowActions, 'data-open-line': openLineStyle, ...(receiptOn ? { 'data-bz-receipt': 'on' } : {}) }}>
            {further.map(renderRow)}
          </Fill>
        </BzLookScope>
      );
    }
  }

  // D261 U6: once anything is ticked, the card's head IS the selection: the count, the money per currency,
  // Freigeben (n) for what the batch may approve (its tooltip names what stays), Ablehnen (n) for every ticked row.
  const selecting = grouped && tickedItems.length > 0;
  const tip = selecting ? approveTip() : '';
  const consequences = [...new Set(toApprove.map((item) => consequenceSentence(item.actionTool, locale, item.dialCapability)).filter((x): x is string => x !== null && x !== ''))];
  const selectionHead = selecting ? (
    <header className="uebersicht-widget__head uebersicht-sugg__head--sel">
      <h2 id="uebersicht-sugg-title" className="visually-hidden">
        {t('dashboard.suggestions.title')}
      </h2>
      <SelectionDock
        className="uebersicht-sugg__sel"
        count={tickedItems.length}
        approveCount={toApprove.length}
        rejectCount={toReject.length}
        // The money beside Freigeben is what it would BOOK (critic D261 #5, Pendenzen's N4 R2-L1): never a set-aside, an
        // ignored line or a row that is not sent to approve.
        totals={batchTotalsOf(amountsOf(toApprove.filter(postsEntry)))}
        books={toApprove.some(postsEntry)}
        quiet={confirmOpen}
        running={busy === BATCH_BUSY}
        info={[tip, ...consequences].join(' ')}
        approveTip={tip}
        onApprove={() => {
          if (decideCtx.batchMode === 'all_with_confirm') setConfirmOpen(true);
          else void runBatch('approve_drafted_actions');
        }}
        onReject={() => void runBatch('reject_drafted_actions')}
        onClear={() => {
          setTicked(new Set());
          setBatchStatus(new Map());
        }}
      />
    </header>
  ) : null;

  return (
    <section ref={cardRef} className={`uebersicht-widget uebersicht-sugg uebersicht-sugg--${frame === 'none' ? 'bare' : 'card'}${grouped ? ' uebersicht-sugg--grouped' : ''}`} aria-labelledby="uebersicht-sugg-title">
      {selectionHead ?? (
        <header className="uebersicht-widget__head">
          <span className="uebersicht-widget__titlebar">
            <AgentMarkGlyph size={16} className="uebersicht-sugg__mark" aria-hidden="true" />
            <h2 id="uebersicht-sugg-title" className="uebersicht-widget__title">
              {t('dashboard.suggestions.title')}
            </h2>
            {count !== null && count > 0 ? (
              <span className="uebersicht-sugg__count t-num" aria-label={t('dashboard.suggestions.count', { count })}>
                {count}
              </span>
            ) : null}
          </span>
          <span className="uebersicht-widget__aside">
            {tools !== undefined && <span className="uebersicht-sugg__tools">{tools}</span>}
            {count !== null && count > 0 ? (
              <Link to="/attention" className="uebersicht-sugg__all">
                {/* D216 U7: in a narrow card the chevron alone, its words for a reader (the head keeps one line). */}
                <span className="uebersicht-sugg__all-word">{grouped || count > SUGGESTION_ROWS ? t('dashboard.suggestions.allCount', { count }) : t('dashboard.suggestions.all')}</span>
                <ChevronRightGlyph size={16} />
              </Link>
            ) : null}
          </span>
        </header>
      )}
      {ruleLine}
      {lineLine}
      {body}
      {approvalQuestion}
      <IssueDunningConfirm
        runId={issueRun === null ? null : String(issueRun.decisionOptions?.find((o) => o.verb === 'issue_dunning_run')?.input.runId ?? issueRun.entityId)}
        workspaceId={workspaceId}
        busy={busy !== null}
        onClose={() => setIssueRun(null)}
        onConfirm={() => {
          const p = issueRun;
          setIssueRun(null);
          if (p !== null) void issueDunning(p);
        }}
      />
      {grouped && (
        <BatchConfirm
          open={confirmOpen}
          books={toApprove.some(postsEntry)}
          count={toApprove.length}
          // The dialog names the same money as the head: only what Freigeben books (critic D261 round 3).
          totals={batchTotalsOf(amountsOf(toApprove.filter(postsEntry)))}
          verbs={[...new Set(toApprove.map((item) => item.actionTool))]}
          onConfirm={() => void runBatch('approve_drafted_actions')}
          onClose={() => setConfirmOpen(false)}
        />
      )}
    </section>
  );
}
