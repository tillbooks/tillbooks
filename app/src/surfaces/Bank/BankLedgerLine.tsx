/**
 * D215 (owner, 20.11.2026, direction B "Buchungssatz", `lines.layout = ledger`, the default): an open bank line on
 * /bank as the one Buchungszeile shared with Pendenzen and the Übersicht (`components/Buchungszeile`).
 *
 *  - CLOSED: the date, the counterparty, the booking text in full ink, what it books (the rule's name by
 *    `bank.rule_name`, a turnover preset, the account with the agent's mark, "Aufgeteilt auf n Konten", the open
 *    item), the signed amount, and the actions: Ablehnen while the agent's draft stands, the star only under
 *    `lines.rule_save = star`, the check (Buchen, the line's one money commit, exactly the D195 row's: the same
 *    book state, the same host decision) and Mehr.
 *  - OPEN: the booking text's field and the rule dropdown on the row line; the legs Soll | Haben | MWST | Betrag read
 *    off the engine's composition (`compose_entry`), the counter account (the D195 account list, its rules group
 *    gone to the rule dropdown) and its MWST as fields, a split's positions as fields with their amounts, the VAT
 *    legs and the bank side plain; a payout booked by a turnover preset shows its legs read-only (D212 phase B
 *    brings the payout's own legs); the facts and the rare actions on the left (`lines.rare_actions`).
 *
 * Every act is the host's (`Bank.tsx`), on the same handlers the D195 row uses: nothing here books.
 */
import { useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';

import { formatDate, formatMoney, useI18n, useT } from '../../i18n';
import { PickerButton } from '../../components/AccountCombobox';
import { BelegPreview } from '../../components/BelegPreview';
import { IconButton } from '../../components/IconButton';
import { Modal } from '../../components/Modal';
import { Select, type SelectGroup } from '../../components/Select';
import { TaxCodeCombobox, taxCodeFieldName, taxCodeName } from '../../components/TaxCodeCombobox';
import { Tooltip } from '../../components/Tooltip';
import { StatusWarnGlyph, VOCABULARY } from '../../components/icons';
import { usePref } from '../../lib/prefs';
import { BzBooking, useBookingView } from '../../components/Buchungszeile/BzBooking';
import { captionsPerLeg, draftedSteps, foldVatParts, inputTaxCodeFor, readableBankText, throughSteps, type BookingPart, type BookingStep } from '../../components/Buchungszeile/steps';
import { usePayoutMatch } from './usePayoutMatch';
import {
  BzFacts,
  BzFieldTip,
  BzLegs,
  BzLine,
  BzMoreMenu,
  BzRareIcons,
  BzRuleSelect,
  BzSourceGlyph,
  type BzRuleOption,
  RULE_NEW,
  RULE_NONE,
  alreadySays,
  bzFigure,
  bzListDate,
  useBzNarrow,
  useBzReceipt,
  useBzRoom,
  type BzBooks,
  type BzLeg,
  type BzRareAction,
  type BzSide,
} from '../../components/Buchungszeile/Buchungszeile';
import { legPairsOf, netOn } from '../../components/Buchungszeile/legs';
import { ReceiptMark } from '../../components/Buchungszeile/ReceiptMark';
import { attachIdsOf, receiptMissing, receiptStateOf } from '../../components/Buchungszeile/receipt';
import { LineReceiptPeek } from './LineReceiptPeek';
import { ruleColumnWords, ruleDisplayName, ruleHintWords, ruleMatchWords } from '../../components/Buchungszeile/ruleEffect';
import type { BankInboxLine, BankStandard, DraftTarget, LineVorschlag, RowDraft } from './model';
import { VAT_ACCOUNT_NUMBERS, absAmount, accountsKey, bookTargetOf, composeVerdictError, draftTargetOf, isBookable, isCredit, isPayoutTarget, lineDate, lineRuleIds, needsRuleChoice, parseMoneyInput, payoutChoiceOf, payoutBreakdownOf, payoutRuleIdOf, proposalTarget } from './model';
import type { ProposalPrecedence } from './useProposalPrecedence';
import { payoutRefusalWords } from './payoutWarning';
import type { Lookups } from './lookups';
import { accountLabel, partyOf, targetParts, taxCodeFor, vatPickerShows } from './lookups';
import { activePreset, inlinePickerModel, resolvePick, type PickResult, type TurnoverPreset } from './pickers';
import { restZeroReason } from './rules';
import { bankComposeRequest, previewLinesOf, vatAccountIdsOf } from './bankCompose';
import { useBankCompose, useTargetCompose } from './useBankCompose';
import { needsBookingPreview, previewBookState, useBookingPreview } from './BookingModes';
import { bookStateOf, nextSplitKey, takesBookingText, type SplitDraft, type SplitState } from './rowState';
import { duplicateFlagOf, lineFactsOf } from './statementFacts';
import { useRowDrop } from './InboxRow';
import { useLinkedFiles } from './InlineStrip';
import { vatCheckOf } from './InlineRow';
import { PayoutComposition } from './PayoutComposition';
import { PayoutEntriesTable, usePayoutEntries } from './PayoutEntries';

const AttachGlyph = VOCABULARY.attach.glyph;

/** The kinds whose natural direction is money in: their codes lead the MWST list on a credit. */
const MONEY_IN_KINDS: ReadonlySet<string> = new Set(['output', 'zero', 'exempt']);

export interface BankLedgerLineProps {
  workspaceId: string;
  line: BankInboxLine;
  draft: RowDraft | undefined;
  lookups: Lookups;
  presets: readonly TurnoverPreset[];
  selected: boolean;
  /**
   * Judge round 4, round 2 (W5): the line lives in a list beside a docked detail area ("Unten", "Rechts"): it never
   * opens in place; the selected one is marked current, and the area shows it.
   */
  inArea?: boolean;
  onToggle: () => void;
  onDropFiles: ((files: File[]) => void) | null;
  accountName?: string;
  fresh?: boolean;
  justCommitted?: boolean;
  busy: boolean;
  vorschlag: LineVorschlag | undefined;
  /** D271: the line is in «Brauchen dich» (`bankNeedsYou`); an outflow there with nothing attached shows the dashed clip. */
  needsYou?: boolean;
  canBook: (target: DraftTarget) => boolean;
  canPost: boolean;
  canAttach: boolean;
  canDecideVorschlag: boolean;
  /** `bank.rule_name`, `lines.rare_actions`, `lines.rule_save`. */
  ruleNameMode: string;
  rareMode: 'icons' | 'menu';
  /** D216 Z2 (`lines.rare_place`): the rare icons in the actions column (the default) or under the facts. */
  rarePlace?: 'actions_column' | 'bottom_left';
  /** D216 Z9 (`appearance.list_date`). */
  listDate?: 'short' | 'full';
  starMode: boolean;
  onPick: (result: PickResult) => void;
  onClear: () => void;
  onVat: (code: string) => void;
  text: string;
  onText: (text: string) => void;
  onBook: () => void;
  approveMode?: 'direct' | 'review';
  onReview?: () => void;
  /** Ablehnen: the agent's Vorschlag on this line is rejected (the line stays open). */
  onReject: (() => void) | null;
  /** The rule dropdown: another of the payer's rules, or "Keine Regel" (the legs as they stand). */
  onPickRule: (standardId: string) => void;
  onNoRule: () => void;
  onIgnore: () => void;
  onSaveRule: (() => void) | null;
  /**
   * D216 W6 (`lines.rule_note = ask`): "Neue Regel aus dieser Zeile" saved at once (`ruleSaveWords.kind = now`)
   * first offers the comment to the agent; this saves it with the comment (empty: none). Null: no such save here.
   */
  onSaveRuleWithNote?: ((note: string, pin: string | null) => void) | null;
  ruleNote?: 'ask' | 'off';
  /** D216 (`bank.proposal_precedence`): a rule and the agent disagreeing are both named (`show_both`, the default). */
  precedence?: ProposalPrecedence;
  /** What "Neue Regel aus dieser Zeile" does: save now (replacing the slot rule, by id), or open the rule form. */
  ruleSaveWords: { kind: 'now' | 'form'; replaces: string | null } | null;
  onLink: () => void;
  onAttach: () => void;
  onAgent: () => void;
  bookRef: (el: HTMLButtonElement | null) => void;
  picked: boolean;
  onTogglePick: () => void;
  /** Aufteilen: the split under way, its state and its edits. */
  split: SplitDraft | undefined;
  splitState: SplitState | null;
  onSplit: () => void;
  onSplitChange: (next: SplitDraft) => void;
  /** An editor the line cannot hold in its legs (Abgleichen, a rule's amounts, Ignorieren with a note), and a refusal. */
  panel: ReactNode | null;
  /** The possible-duplicate question of a flagged line (it locks Buchen), with its two answers; null when none. */
  question: ReactNode | null;
  refusal: ReactNode | null;
  /** "Beleg lesen": the receipt with its figures to confirm (the line's LineBeleg). */
  reader: ReactNode;
  /** The one captured receipt that fits the line, assigned on a click (A41.1), or null. */
  onAssignCandidate: (() => void) | null;
  /**
   * A42 section 19: the chooser of payouts for a line the book asks about (`PayoutChooser`), above the booking; null
   * for every other line.
   */
  chooser?: ReactNode | null;
  /** The provider's number of the payout a person chose for this line in the chooser, for the closed row's words. */
  chosenPayout?: string | null;
  /** Why the line asks, for the closed row's hover: «3 Auszahlungen über 1'240.00, 2 Bankzeilen». */
  payoutWhy?: string | null;
  /**
   * D224 (`bank.line_view = pendenzen`, the default): the line is the Pendenzen line of D218: the row never changes
   * when it opens, the text and rule fields open above the booking, the booking reads as steps (`BzBooking`), the
   * bank's details on the left with the rare actions under them. False keeps the D215/D216 Bank line.
   */
  pilot?: boolean;
}

/** Rappen as the plain decimal a field holds ("12.00"). */
function fieldOf(minor: number): string {
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
}

export function BankLedgerLine(p: BankLedgerLineProps) {
  const t = useT();
  const { locale } = useI18n();
  const { line, draft, lookups, presets, busy } = p;
  const [textDraft, setTextDraft] = useState<string | null>(null);
  const [picker, setPicker] = useState<string | null>(null);
  const [view, setView] = useState<'none' | 'full' | 'read'>('none');
  // D216 W6: the comment to the agent while a new rule from this line waits to be saved (null: not asking), with the
  // slot pin captured when "Neue Regel aus dieser Zeile" was PICKED (critic LOW 6): a refetch before the save must
  // never move the pin to a rule saved meanwhile in another tab, which the save would then replace unnamed.
  const [ruleAsk, setRuleAsk] = useState<string | null>(null);
  const [rulePin, setRulePin] = useState<string | null>(null);
  const target = draft?.target ?? null;
  const party = partyOf(t, line);
  const preset = activePreset(presets, target);
  const choosing = needsRuleChoice(line, draft);
  const credit = isCredit(line);
  const bankLedger = lookups.bankById.get(line.bankAccountId)?.ledgerAccountId ?? null;
  const proposal = proposalTarget(line);
  // D216 W3: a processor payout booked with all its parts. Its legs are the engine's plan, shown read-only and sent
  // exactly as proposed (the settlement marker with the plan digest); a plan the engine refused books nothing.
  const payout = isPayoutTarget(target) ? target : null;
  const payoutFacts = payoutBreakdownOf(line);
  const payoutRefused = target === null && payoutFacts !== null ? payoutFacts.refused : null;
  const payoutAsk = payoutChoiceOf(line);
  const chooser = p.chooser ?? null;
  const duplicate = duplicateFlagOf(line);
  const open = p.selected && p.inArea !== true;
  // D224: the person's view of the open booking, D218's keys (each a setting, the owner's pick the default).
  const pilot = p.pilot === true;
  const [multiPref] = usePref<string>('lines.multi_view');
  const [startPref] = usePref<string>('lines.multi_start');
  const [allPlacePref] = usePref<string>('lines.multi_all_place');
  const [partFieldsPref] = usePref<string>('lines.part_fields');
  const [vatMarkPref] = usePref<string>('lines.vat_mark');
  const [namesPref] = usePref<string>('lines.account_names');
  const [detailsPref] = usePref<string>('lines.details_place');
  const [bankTextPref] = usePref<string>('lines.bank_text');
  const [partNamesPref] = usePref<string>('lines.part_names');
  const [, , ruleSaveMeta] = usePref<string>('lines.rule_save');
  const bookingView = useBookingView(multiPref, startPref, partFieldsPref, vatMarkPref, namesPref, allPlacePref);
  const detailsPlace: 'left' | 'right' | 'top' = detailsPref === 'right' || detailsPref === 'top' ? detailsPref : 'left';
  const payoutMatch = usePayoutMatch(p.workspaceId, line.bankTxnId, pilot && open && payout !== null, payout?.settlement.payoutEventId ?? null);
  const amountWords = formatMoney(absAmount(line), line.currency);
  const accountOf = (id: string) => {
    const a = lookups.chartById.get(id);
    return a === undefined ? undefined : { number: a.number, name: a.name };
  };
  const taxKind = (code: string) => lookups.taxByCode.get(code)?.kind;
  const ruleShape = (rule: BankStandard) => ({ outcome: rule.outcome, legs: rule.legs, viaAccountId: rule.viaAccountId, label: rule.label, counterpartyLabel: rule.counterpartyLabel, direction: rule.direction, matchText: rule.matchText });
  const ruleName = (rule: BankStandard) => ruleDisplayName(t, p.ruleNameMode, ruleShape(rule), accountOf, taxKind);
  // D262 round 3, item 1 (`lines.account_room`): in the row's "Buchen auf" column a one-account rule shows its account.
  const room = useBzRoom();
  const ruleColumn = (rule: BankStandard) => ruleColumnWords(t, p.ruleNameMode, ruleShape(rule), accountOf, taxKind, room);

  // --- Buchen's state, exactly the D195 row's ------------------------------------------------------------
  const ruleTarget = target?.kind === 'rule' ? target : null;
  const ruleCompose = useTargetCompose(p.workspaceId, line.bankTxnId, ruleTarget !== null && isBookable(line, ruleTarget) ? bookTargetOf(ruleTarget) : null, { debounceMs: 250 });
  const ruleRefusal = ruleCompose.status === 'answered' ? composeVerdictError(ruleCompose.answer) : ruleCompose.status === 'failed' ? ruleCompose.error : null;
  const restZero = ruleRefusal?.error === 'rest_is_zero';
  const allowed = target === null || p.canBook(target);
  const ruleBook = bookStateOf(t, line, target, { allowed, restZero: restZero && ruleTarget !== null ? restZeroReason(t, lookups, ruleTarget) : false, split: p.splitState });
  const preview = useBookingPreview(p.workspaceId, line, target);
  const computedBook = needsBookingPreview(target) ? previewBookState(t, locale, line, preview, ruleBook) : ruleBook;
  const book = duplicate !== null
    ? { enabled: false, reason: t('bankInbox.duplicate.bookWhy') }
    : payoutRefused !== null
      ? { enabled: false, reason: payoutRefusalWords(t, payoutRefused) }
      : choosing && computedBook.reason !== null ? { ...computedBook, reason: t('bankInbox.book.why.rule') } : computedBook;

  // --- the composition: the legs as the engine would book them -------------------------------------------
  // D216 W3: a payout's legs are the engine's plan as it stands; nothing re-composes them here.
  const direct = payout === null && target?.kind === 'accounts' && (target.viaAccountId ?? '') === '' && target.legs.every((g) => g.accountId !== '') ? target : null;
  const routed = payout === null && target !== null && direct === null && target.kind !== 'existing_entry' && target.kind !== 'ignore' && isBookable(line, target) ? bookTargetOf(target) : null;
  const directCompose = useBankCompose(p.workspaceId, open && direct !== null ? bankComposeRequest(line, direct.legs, bankLedger) : null, { currency: line.currency });
  const routedCompose = useTargetCompose(p.workspaceId, line.bankTxnId, open ? routed : null);
  const compose = direct !== null ? directCompose : routedCompose;
  const composed = compose.status === 'answered' && compose.answer.composed ? previewLinesOf(compose.answer) : null;
  const vatIds = compose.status === 'answered' ? vatAccountIdsOf(compose.answer) : new Set<string>();

  // --- what it books, in words -------------------------------------------------------------------------
  const appliedRuleId = target?.kind === 'rule' ? target.standardId : target?.kind === 'ignore' ? (target.standardId ?? null) : draft?.source === 'proposal' ? (line.standardId ?? null) : null;
  const appliedRule = appliedRuleId === null ? undefined : lookups.standardById.get(appliedRuleId);
  const parts = targetParts(t, lookups, line, target);
  const ruleGone = target?.kind === 'rule' && lookups.standardById.size > 0 && lookups.standardById.get(target.standardId) === undefined;
  // 20.12.2026 (`lines.missing_mark`, default on): an open line a person can book that lacks its account is marked.
  const [missingPref] = usePref<string>('lines.missing_mark');
  const markMissing = missingPref !== 'off' && p.canPost;
  const books: BzBooks = ((): BzBooks => {
    // A42 section 19: a line the book asks about says so, with the warn mark, until a person chose.
    if (target === null && payoutAsk !== null && !payoutAsk.saidNone) return { words: t('bankInbox.payoutChooser.choose'), source: null, empty: true, missing: true, missingMark: 'triangle', ...(p.payoutWhy != null ? { missingTip: p.payoutWhy } : {}) };
    // The line a person called no payout says so until an account stands on it.
    if (target === null && payoutAsk?.saidNone === true && !choosing) return { words: t('bankInbox.payoutChooser.none'), source: null, none: true };
    if (target === null) return { words: t(choosing ? 'bankInbox.rules.chooser.placeholder' : 'lines.chooseAccount'), source: null, empty: true, ...(markMissing && !choosing ? { missing: true } : {}) };
    if (payout !== null && payoutAsk !== null && p.chosenPayout != null) return { words: t('bankInbox.payoutChooser.chosen', { number: p.chosenPayout }), source: pilot ? 'payout' : 'new', sourceTip: t('bankInbox.payoutChooser.chosenTip'), wordsTip: t('bankInbox.payoutChooser.chosenTip'), figures: true };
    if (payout !== null) return { words: t('bankInbox.reason.payout_breakdown'), source: pilot ? 'payout' : 'new', sourceTip: payoutAsk !== null ? t('bankInbox.payoutChooser.chosenTip') : pilot ? t('lines.source.payout') : t('bankInbox.payoutPlan.tip') };
    if (appliedRule !== undefined) return { ...ruleColumn(appliedRule), source: 'rule', sourceTip: t('lines.rule.ruleTip', { match: ruleMatchWords(t, appliedRule) }) };
    // D216 Z7: a rule the draft names that is no longer live: the cell still shows an account (what the engine
    // proposes for the line now), and "changed" is said once, by the glyph before the date.
    if (target.kind === 'rule' && lookups.standardById.size > 0 && lookups.standardById.get(target.standardId) === undefined) {
      const now = proposal !== null && proposal.kind !== 'rule' ? targetParts(t, lookups, line, proposal) : null;
      return now !== null && now.name !== ''
        ? { code: now.code !== '' ? now.code : null, words: now.name, source: draft?.source === 'agent' ? 'agent' : null }
        : { words: t('lines.chooseAccount'), source: draft?.source === 'agent' ? 'agent' : null, empty: true, ...(markMissing ? { missing: true } : {}) };
    }
    if (preset !== null) return { words: preset.name, source: null };
    if (p.splitState !== null) return { words: t('lines.rule.effectMany', { count: new Set(p.split?.legs.map((l) => l.accountId).filter((x) => x !== '')).size }), source: null };
    // D224: an open invoice names its source with the invoice glyph, as on Pendenzen.
    if (pilot && target.kind === 'open_item') return { code: parts.code !== '' ? parts.code : null, words: parts.name, source: 'item', sourceTip: t('lines.source.item') };
    return { code: parts.code !== '' ? parts.code : null, words: parts.name, source: draft?.source === 'agent' ? 'agent' : null };
  })();

  // --- the row's actions -------------------------------------------------------------------------------
  const match = target?.kind === 'existing_entry';
  const ignoring = target?.kind === 'ignore';
  const inert = busy || !book.enabled;
  // A changed draft (`changedSinceProposal`) cannot be approved: the check books the person's own booking (the host's
  // decideLine), so it is named Buchen, as on Pendenzen.
  const approvesVorschlag = p.vorschlag !== undefined && p.vorschlag.actionTool === 'book_bank_line' && draft?.source === 'agent' && p.vorschlag.changedSinceProposal !== true;
  const review = p.approveMode === 'review';
  const commitName = match ? t('bankInbox.row.match') : ignoring ? t('bankInbox.row.ignoreRule') : approvesVorschlag ? t('bankInbox.row.approve.vorschlag') : t('bankInbox.row.book');
  const said = [review && book.enabled ? t('bankInbox.row.approve.review') : '', book.enabled ? '' : (book.reason ?? '')].filter((x) => x !== '').join('. ');
  const narrow = useBzNarrow();
  const rejectOffered = p.onReject !== null && p.vorschlag !== undefined && p.vorschlag.actionTool === 'book_bank_line' && draft?.source === 'agent' && p.canDecideVorschlag;
  const rare: BzRareAction[] = [];
  // D216 Z3 B: on a phone line 2 holds only the check and Mehr; Ablehnen moves into Mehr.
  if (narrow && rejectOffered) rare.push({ key: 'reject', label: t('lines.act.reject'), onSelect: () => p.onReject?.(), disabled: busy });
  const needsReceipt = line.needsReceipt === true;
  if (p.canAttach) rare.push({ key: 'attach', label: needsReceipt ? t('lines.act.attachMissing') : t('lines.act.attach'), warn: needsReceipt, onSelect: p.onAttach, disabled: busy });
  if (p.canPost) rare.push({ key: 'link', label: match ? t('lines.act.unlink') : t('lines.act.link'), on: match, onSelect: match ? p.onClear : p.onLink, disabled: busy });
  if (p.canPost) rare.push({ key: 'ignore', label: t('lines.act.ignore'), onSelect: p.onIgnore, disabled: busy });
  rare.push({ key: 'agent', label: t('lines.act.agent'), onSelect: p.onAgent });
  const acts = (
    <>
      {rejectOffered && !narrow && <IconButton icon="reject" small context={party} disabled={busy} onClick={() => p.onReject?.()} />}
      {(pilot ? (p.starMode || ruleSaveMeta.isDefault) && appliedRule === undefined && payout === null : p.starMode) && p.onSaveRule !== null && (
        <IconButton icon="rule" small name={t('lines.act.rule')} context={party} disabled={busy} onClick={p.onSaveRule} />
      )}
      <span className="bank-row__approve-slot" ref={(el) => p.bookRef(el?.querySelector('button') ?? null)}>
        <IconButton
          icon="approve"
          name={commitName}
          context={said !== '' ? said : t('bankInbox.row.approve.context', { party, amount: amountWords })}
          small
          placement="bottom"
          className="bank-row__book bank-row__approve bank-check bz-commit"
          data-approve-mode={p.approveMode ?? 'direct'}
          aria-disabled={inert ? true : undefined}
          aria-busy={busy ? true : undefined}
          onKeyDown={(e: KeyboardEvent<HTMLButtonElement>) => {
            if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
          }}
          onClick={(e: MouseEvent<HTMLButtonElement>) => {
            e.stopPropagation();
            if (inert) return;
            if (review && p.onReview !== undefined) p.onReview();
            else p.onBook();
          }}
        />
      </span>
      <BzMoreMenu label={t('bankInbox.row.more', { party, amount: amountWords })} open={open} mode={p.rareMode} actions={p.canPost || p.rareMode === 'menu' || !open ? rare : rare.filter((a) => a.key === 'agent' || a.key === 'reject')} disabled={busy} always={pilot} />
    </>
  );

  // --- the open row line: the text field and the rule dropdown ------------------------------------------
  const shownText = textDraft ?? p.text;
  const textField = takesBookingText(target) ? (
    <Tooltip content={t('lines.text')}>
      <input
        type="text"
        className="bz-field"
        aria-label={t('bankInbox.inline.textLabel', { party })}
        value={shownText}
        // D261 fix 2 (a): as wide as its words, so the open row's rule gives way before the text is cut.
        size={Math.max(16, shownText.length + 2)}
        disabled={busy}
        onChange={(e) => setTextDraft(e.target.value)}
        onBlur={() => {
          if (textDraft !== null && textDraft !== p.text) p.onText(textDraft);
          setTextDraft(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          if (e.key === 'Escape') setTextDraft(null);
        }}
      />
    </Tooltip>
  ) : (
    <span className="bz-plain">{parts.name}</span>
  );
  const newRuleHint = (w: { kind: 'now' | 'form'; replaces: string | null }): string => {
    if (w.kind === 'form') return t('lines.rule.newHintForm');
    const replaced = w.replaces === null ? undefined : lookups.standardById.get(w.replaces);
    return replaced === undefined ? t('lines.rule.newHintNow') : t('lines.rule.newHintNowReplaces', { name: ruleName(replaced) });
  };
  const ruleIds = lineRuleIds(line).filter((id) => lookups.standardById.get(id)?.invalidReason === null);
  // D216 (`bank.proposal_precedence = show_both`): a Buchungsregel proposes the line and the agent's Vorschlag books
  // it otherwise. The rule field and the legs show what Buchen books (the line's current target); the OTHER proposal
  // is named once, unselected, at the head of the legs (critic LOW 2: never the rule shown selected while Buchen
  // books the agent's draft).
  const ruleProposed = ['standard', 'rule_needs_amount', 'rule_computed', 'rule_ignore'].includes(String(line.proposal?.reasonCode ?? ''));
  const proposingRule = ruleProposed && line.standardId !== null && line.standardId !== undefined ? lookups.standardById.get(line.standardId) : undefined;
  const agentTarget = p.vorschlag !== undefined && p.vorschlag.actionTool === 'book_bank_line' ? draftTargetOf(p.vorschlag.payload.target) : null;
  const showBoth = (p.precedence ?? 'show_both') === 'show_both' && proposingRule !== undefined && agentTarget !== null && accountsKey(agentTarget) !== accountsKey(proposal);
  const ruleValue = target?.kind === 'rule' ? `rule:${target.standardId}` : appliedRule !== undefined ? `rule:${appliedRule.id}` : RULE_NONE;
  // 20.12.2026: the rule the line was made by is named even when it is not in the line's own list.
  const appliedOption = ((): BzRuleOption | null => {
    const id = ruleValue.startsWith('rule:') && ruleValue !== RULE_NONE && ruleValue !== RULE_NEW ? ruleValue.slice(5) : null;
    const r = id === null ? undefined : lookups.standardById.get(id);
    return r === undefined ? null : { id: r.id, name: ruleName(r), match: ruleHintWords(t, p.ruleNameMode, ruleShape(r), accountOf, taxKind) };
  })();
  // A payout made by a D221 payout rule (`reasonParams.payoutRuleId`, never read before): its field names that rule.
  const payoutRule = payout !== null ? lookups.standardById.get(payoutRuleIdOf(line) ?? '') : undefined;
  // Buchen books the agent's draft: the rule's proposal is the other one; otherwise the agent's is.
  const booksAgent = showBoth && agentTarget !== null && target !== null && accountsKey(target) === accountsKey(agentTarget);
  // Judge round 4 (Z2): the rule is named once, in its field. Its caption at the head of the legs only says
  // something when the two proposals book OTHER accounts; booking the same ones it repeated what the legs show.
  const sameAccounts = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');
  const accountsOf = (x: DraftTarget | null): string[] | null =>
    x === null ? null : x.kind === 'accounts' ? x.legs.map((l) => l.accountId) : x.kind === 'rule' ? (lookups.standardById.get(x.standardId)?.legs.map((l) => l.accountId) ?? null) : null;
  const agentAccounts = accountsOf(agentTarget);
  const ruleAltRepeats = proposingRule !== undefined && agentAccounts !== null && sameAccounts(proposingRule.legs.map((l) => l.accountId), agentAccounts);
  const altLine = !showBoth || ruleAltRepeats ? null : booksAgent && proposingRule !== undefined ? (
    <span className="bz-alt" data-alt-source="rule">
      <BzSourceGlyph source="rule" tip={t('lines.rule.ruleTip', { match: ruleMatchWords(t, proposingRule) })} />
      <span>{ruleName(proposingRule)}</span>
    </span>
  ) : agentTarget !== null ? (
    (() => {
      const agentParts = targetParts(t, lookups, line, agentTarget);
      return (
        <span className="bz-alt" data-alt-source="agent">
          <BzSourceGlyph source="agent" tip={t('lines.source.agent')} />
          {agentParts.code !== '' && <span className="bz-no t-num">{agentParts.code}</span>}
          <span>{agentParts.name}</span>
        </span>
      );
    })()
  ) : null;
  // D216 W3: a payout booked with all its parts takes no rule (a rule would drop its settlement marker): the field
  // names the payout, its glyph and words, where a rule would stand.
  const ruleField = payout !== null ? (
    <span className="bz-plain bz-payout-words" data-payout-words="">
      <BzSourceGlyph source={pilot ? 'payout' : 'new'} tip={t('bankInbox.payoutPlan.tip')} pilot={pilot} />
      <span>{payoutRule !== undefined ? ruleName(payoutRule) : t('bankInbox.reason.payout_breakdown')}</span>
    </span>
  ) : (
    <BzRuleSelect
      party={party}
      rules={ruleIds.flatMap((id) => {
        const r = lookups.standardById.get(id);
        return r === undefined ? [] : [{ id, name: ruleName(r), match: ruleHintWords(t, p.ruleNameMode, ruleShape(r), accountOf, taxKind) }];
      })}
      value={ruleValue}
      applied={appliedOption}
      // Review item 5: always in the list (so the person learns where it lives), disabled with its reason until the
      // line books one account.
      newRule={p.starMode ? null : p.onSaveRule !== null && p.ruleSaveWords !== null ? { offered: true, hint: newRuleHint(p.ruleSaveWords) } : { offered: true, disabled: true, hint: t('lines.rule.newNeedsAccount') }}
      // D216 W3: a payout booked with all its parts takes no rule (a rule would drop its settlement marker).
      disabled={busy || !p.canPost || payout !== null}
      onPick={(v) => {
        if (v === RULE_NEW && (p.ruleNote ?? 'ask') === 'ask' && p.ruleSaveWords?.kind === 'now' && (p.onSaveRuleWithNote !== undefined && p.onSaveRuleWithNote !== null)) {
          setRulePin(p.ruleSaveWords.replaces);
          setRuleAsk('');
        }
        else if (v === RULE_NEW) p.onSaveRule?.();
        else if (v === RULE_NONE) p.onNoRule();
        else p.onPickRule(v.slice('rule:'.length));
      }}
    />
  );

  // --- the legs ------------------------------------------------------------------------------------------
  const plain = (id: string | null): BzSide => {
    if (id === null) return { kind: 'none' };
    const a = lookups.chartById.get(id);
    return { kind: 'plain', number: a?.number ?? '', name: a?.name ?? accountLabel(lookups, id) };
  };
  const bankSide = plain(bankLedger);
  // D216 W3 (critic LOW 4): the payout's entries of an earlier MWST period, each under its date, below the line's own.
  const payoutEntries = usePayoutEntries(p.workspaceId, line, bankLedger, open ? payout : null);
  const pickerModel = inlinePickerModel(t, lookups, line, target, presets, p.canPost);
  const accountPicker = (key: string, label: string, accountId: string | null, onChange: (id: string) => void, withModel: boolean) => {
    const a = accountId === null ? undefined : lookups.chartById.get(accountId);
    const options = withModel ? pickerModel.options.filter((o) => o.group !== 'rules') : lookups.chart.filter((x) => x.id !== bankLedger).map((x) => ({ id: `acc:${x.id}`, code: x.number, label: x.name, group: 'accounts', current: x.id === accountId }));
    const groups = withModel ? pickerModel.groups.filter((g) => g.key !== 'rules') : [{ key: 'accounts', label: t('bankInbox.picker.groupAccounts') }];
    return (
      <PickerButton
        label={label}
        options={options}
        groups={groups}
        value=""
        onChange={onChange}
        searchLabel={t('bankInbox.inline.search')}
        noMatchLabel={t('bankInbox.picker.noMatch')}
        open={picker === key}
        onOpenChange={(o) => setPicker(o ? key : null)}
        disabled={busy}
        className={`bz-picker${a === undefined && preset === null ? ' bz-picker--empty' : ''}${a === undefined && preset === null && markMissing ? ' bz-picker--missing' : ''}`}
        width={360}
      >
        {preset !== null && withModel ? (
          <span className="picker-trigger__name">{preset.name}</span>
        ) : a === undefined ? (
          <>
            {markMissing && (
              <span className="bz-missing" data-missing="" title={t('lines.chooseAccount')}>
                <StatusWarnGlyph size={16} />
              </span>
            )}
            <span className="picker-trigger__placeholder">{t('lines.chooseAccount')}</span>
          </>
        ) : (
          <>
            <span className="picker-trigger__code t-num">{a.number}</span>
            <span className="picker-trigger__name">{a.name}</span>
          </>
        )}
      </PickerButton>
    );
  };
  const onRowPick = (id: string) => {
    const result = resolvePick(lookups, line, id, proposal, p.vorschlag);
    if (result.kind === 'clear') p.onClear();
    else p.onPick(result);
  };
  const singleLeg = p.splitState === null && target?.kind === 'accounts' && target.legs.length === 1 && (target.viaAccountId ?? '') === '' && preset === null ? target.legs[0] : undefined;
  const vatCheck = vatCheckOf(line);
  const vatSelect = (code: string, accountId: string, label: string, onChange: (code: string) => void, vatAccount: string | null = null) => {
    // D216 Z2: no MWST row where MWST cannot apply (the account carries none).
    if (!vatPickerShows(lookups, { accountId, taxCode: code })) return null;
    const date = lineDate(line);
    const fits = lookups.taxCodes.filter((c) => MONEY_IN_KINDS.has(c.kind) === credit);
    const others = lookups.taxCodes.filter((c) => MONEY_IN_KINDS.has(c.kind) !== credit);
    const full = (c: (typeof lookups.taxCodes)[number]) => {
      const name = taxCodeFieldName(t, c, date);
      return c.formLine !== undefined && c.formLine !== '' ? t('bankInbox.inline.vatWithZiffer', { name, ziffer: c.formLine }) : name;
    };
    const chosen = lookups.taxCodes.find((c) => c.code === code);
    const groups: SelectGroup[] = [
      { label: t(credit ? 'bankInbox.row.vatGroupIn' : 'bankInbox.row.vatGroupOut'), options: fits.map((c) => ({ value: c.code, label: full(c) })) },
      ...(others.length > 0 ? [{ label: t('bankInbox.row.vatGroupOther'), options: others.map((c) => ({ value: c.code, label: full(c) })) }] : []),
    ];
    // The MWST row names the VAT account the engine books and the rate ("1170 Vorsteuer 8.1 %").
    const shown = chosen === undefined ? t('taxCode.none') : `${vatAccount !== null ? `${vatAccount} ` : ''}${taxCodeName(t, chosen, date)}`;
    return (
      <BzFieldTip content={vatCheck === 'differs' ? `${chosen === undefined ? t('taxCode.none') : full(chosen)}. ${t('bankInbox.inline.vatDiffers')}` : chosen === undefined ? t('taxCode.none') : full(chosen)}>
        {(onOpenChange) => (
          <span className="bz-k">
            <Select
              ariaLabel={label}
              value={code}
              options={[{ value: '', label: t('taxCode.none') }]}
              groups={groups}
              onChange={onChange}
              onOpenChange={onOpenChange}
              disabled={busy}
              popMinWidth={280}
              displayLabel={shown}
              className={vatCheck === 'differs' ? 'bz-select bz-select--warn' : 'bz-select'}
            />
          </span>
        )}
      </BzFieldTip>
    );
  };

  const counter = (node: ReactNode) => ({ kind: 'field', node: <span className="bz-k">{node}</span> }) as BzSide;
  // The legs the engine adds beside the person's own (its VAT legs): every composed pair whose account is not one
  // the person books, plain. Read off the lines, so a VAT leg shows even where the answer's captions name none.
  const derivedRows = (lines: NonNullable<typeof composed>, own: readonly string[]): BzLeg[] =>
    legPairsOf(lines, bankLedger, null, vatIds)
      .filter((x) => x.derived || (x.otherId !== null && !own.includes(x.otherId)))
      .map((x) => ({ key: `vat-${x.key}`, debit: plain(x.debitId), credit: plain(x.creditId), amount: <span className="t-num">{bzFigure(x.minor, line.currency)}</span>, derived: true }));

  let legRows: BzLeg[] = [];
  let note: ReactNode = null;
  let withVat = true;
  let onAdd: (() => void) | null = p.canPost && preset === null ? p.onSplit : null;
  if (match) {
    note = t('bankInbox.link.consequence');
    withVat = false;
    onAdd = null;
  } else if (ignoring) {
    note = t('lines.legs.ignored');
    withVat = false;
    onAdd = null;
  } else if (payout !== null) {
    // D216 W3: the plan's legs, read-only: each with the MWST code and the VAT the feed states. A negative leg (a
    // fee, a transfer) books on the other side. No Aufteilen: the parts are the payout's own.
    const date = lineDate(line);
    onAdd = null;
    legRows = payout.legs.map((leg, i) => {
      const normal = leg.amountMinor > 0;
      const side = plain(leg.accountId);
      const code = leg.taxCode !== '' ? lookups.taxCodes.find((c) => c.code === leg.taxCode) : undefined;
      const vat =
        leg.taxCode === '' ? null : <span className="bz-plain">{code !== undefined ? taxCodeName(t, code, date) : leg.taxCode}</span>;
      return {
        key: `payout-${i}`,
        debit: credit === normal ? bankSide : side,
        credit: credit === normal ? side : bankSide,
        ...(vat !== null ? { vat } : {}),
        ...(vat !== null && leg.taxAmountMinor !== undefined ? { vatAmount: <span className="t-num">{bzFigure(leg.taxAmountMinor, line.currency)}</span> } : {}),
        amount: <span className="t-num">{bzFigure(Math.abs(leg.amountMinor), line.currency)}</span>,
      };
    });
  } else if (p.split !== undefined && p.splitState !== null) {
    const split = p.split;
    const setLeg = (key: number, patch: Partial<SplitDraft['legs'][number]>) => p.onSplitChange({ ...split, legs: split.legs.map((l) => (l.key === key ? { ...l, ...patch } : l)) });
    legRows = split.legs.map((leg, i) => {
      const field = accountPicker(`split-acc-${leg.key}`, t('bankInbox.split.accountOf', { n: i + 1 }), leg.accountId === '' ? null : leg.accountId, (id) => {
        const accountId = id.startsWith('acc:') ? id.slice('acc:'.length) : id;
        setLeg(leg.key, { accountId, taxCode: taxCodeFor(lookups, accountId, leg.taxCode) });
      }, false);
      const vat =
        leg.accountId !== '' && vatPickerShows(lookups, leg) ? (
          <span className="bz-k">
            <TaxCodeCombobox
              label={t('bankInbox.split.vatOf', { n: i + 1 })}
              codes={lookups.taxCodes}
              value={leg.taxCode}
              direction={credit ? 'in' : 'out'}
              humanLabels={{ date: lineDate(line) }}
              open={picker === `split-vat-${leg.key}`}
              onOpenChange={(o) => setPicker(o ? `split-vat-${leg.key}` : null)}
              onChange={(code) => setLeg(leg.key, { taxCode: code })}
              disabled={busy}
              className="bz-picker"
            />
          </span>
        ) : null;
      const parsed = parseMoneyInput(leg.amount);
      return {
        key: String(leg.key),
        debit: credit ? bankSide : counter(field),
        credit: credit ? counter(field) : bankSide,
        vat,
        amount: (
          <input
            type="text"
            inputMode="decimal"
            className="bz-field t-num"
            aria-label={t('bankInbox.split.amountOf', { n: i + 1, party })}
            aria-invalid={parsed === null || parsed === 0 || undefined}
            value={leg.amount}
            disabled={busy}
            onChange={(e) => setLeg(leg.key, { amount: e.target.value })}
          />
        ),
        remove: split.legs.length > 1 ? <IconButton icon="remove" small context={t('bankInbox.split.position', { n: i + 1 })} disabled={busy} onClick={() => p.onSplitChange({ ...split, legs: split.legs.filter((l) => l.key !== leg.key) })} /> : undefined,
      };
    });
    if (composed !== null) legRows.push(...derivedRows(composed, split.legs.map((l) => l.accountId)));
    const rest = p.splitState.rest;
    const bare = (minor: number) => formatMoney(minor, line.currency).slice(line.currency.length + 1);
    note = rest > 0 ? t('bankInbox.split.restShort', { amount: bare(rest) }) : rest < 0 ? t('bankInbox.split.overShort', { amount: bare(-rest) }) : null;
    onAdd = () => p.onSplitChange({ ...split, legs: [...split.legs, { key: nextSplitKey(), accountId: '', taxCode: '', amount: fieldOf(Math.max(rest, 0)) }] });
  } else if (target === null || singleLeg !== undefined) {
    const accountId = singleLeg?.accountId ?? null;
    const field = accountPicker('target', t('bankInbox.row.targetLabel', { party }), accountId, onRowPick, true);
    const net = composed !== null && accountId !== null ? netOn(composed, accountId) : null;
    // D216 Z2: the leg's MWST is its own row under it, in the field column, with the VAT the engine derives; the
    // derived VAT leg is that row, never a second one.
    const extra = composed !== null ? derivedRows(composed, accountId === null ? [] : [accountId]) : [];
    const vatPair = composed !== null && singleLeg !== undefined && singleLeg.taxCode !== '' ? legPairsOf(composed, bankLedger, null, vatIds).find((x) => x.derived) : undefined;
    const vatAccountId = vatPair === undefined ? null : credit ? vatPair.creditId : vatPair.debitId;
    const vatAccount = vatAccountId === null ? undefined : lookups.chartById.get(vatAccountId);
    const vat = singleLeg !== undefined ? vatSelect(singleLeg.taxCode, singleLeg.accountId, t('bankInbox.row.vatLabel', { party }), p.onVat, vatAccount?.number ?? null) : null;
    legRows = [
      {
        key: 'leg-0',
        debit: credit ? bankSide : counter(field),
        credit: credit ? counter(field) : bankSide,
        ...(vat !== null ? { vat } : {}),
        ...(vat !== null && vatPair !== undefined ? { vatAmount: <span className="t-num">{bzFigure(vatPair.minor, line.currency)}</span> } : {}),
        amount: <span className="t-num">{bzFigure(net ?? absAmount(line), line.currency)}</span>,
      },
      ...(vat !== null && vatPair !== undefined ? extra.filter((r) => r.key !== `vat-${vatPair.key}`) : extra),
    ];
  } else if (composed !== null) {
    // A rule, a preset, a Durchlaufkonto, an open item, a payment run: read off the engine, the account list on
    // the counter side so the person can choose again.
    const via = target.kind === 'accounts' ? (target.viaAccountId ?? null) : target.kind === 'rule' ? (lookups.standardById.get(target.standardId)?.viaAccountId ?? null) : null;
    withVat = false;
    let fieldShown = false;
    legRows = legPairsOf(composed, bankLedger, via, vatIds).map((x) => {
      const editable = !fieldShown && !x.derived && x.otherId !== null && x.otherId !== via && (target.kind === 'accounts' || target.kind === 'open_item' || target.kind === 'payment_batch' || preset !== null);
      if (editable) fieldShown = true;
      const side = (id: string | null): BzSide => (editable && id === x.otherId ? counter(accountPicker('target', t('bankInbox.row.targetLabel', { party }), null, onRowPick, true)) : plain(id));
      return { key: x.key, debit: side(x.debitId), credit: side(x.creditId), amount: <span className="t-num">{bzFigure(x.minor, line.currency)}</span>, derived: x.derived };
    });
    if (preset !== null) {
      note = t('lines.legs.preset');
      onAdd = null;
    }
  } else {
    note = compose.status === 'failed' || compose.status === 'none' ? (book.reason ?? null) : t('lines.legs.loading');
    withVat = false;
  }
  const legs = (
    <>
      {/* D216 Z4: the counter side is the wide one on every booking, so a phone drops the bank side once (the facts
          say "gegen 1020 Bankkonto"). */}
      <BzLegs legs={legRows} withVat={withVat} note={note} onAdd={onAdd} wide={credit ? 'credit' : 'debit'} alt={altLine} />
      {preset !== null && <PayoutComposition workspaceId={p.workspaceId} bankTxnId={line.bankTxnId} currency={line.currency} />}
      {payout !== null && <PayoutEntriesTable entries={payoutEntries} line={line} lookups={lookups} from={1} />}
    </>
  );

  // --- D224: the booking read as steps, the Pendenzen line's BzBooking ---------------------------------------
  // Built from the same state as the legs above (the draft, the split, the engine's composition); only the layout is
  // the Pendenzen line's. Payout parts are read here: changing a part's account is its own unit (D224 point 5).
  let bookingNode: ReactNode = null;
  if (pilot) {
    const lineMinor = credit ? absAmount(line) : -absAmount(line);
    const date = lineDate(line);
    const taxWords = (code: string | null) => {
      if (code === null || code === '') return t('taxCode.none');
      const c = lookups.taxCodes.find((x) => x.code === code);
      return c === undefined ? code : taxCodeName(t, c, date);
    };
    const part = (x: Omit<BookingPart, 'note' | 'vatAccountId'> & Partial<Pick<BookingPart, 'note' | 'vatAccountId'>>): BookingPart => ({ note: null, vatAccountId: null, ...x });
    // D261 fix 2 (c): a VAT account, and the input-tax code a VAT line on it reads as (display only, never booked).
    const isVatLedger = (id: string) => vatIds.has(id) || VAT_ACCOUNT_NUMBERS.includes(lookups.chartById.get(id)?.number ?? '');
    const vatCodeFor = (vatAccountId: string, vatMinor: number, netMinor: number) => inputTaxCodeFor(lookups.taxCodes, lookups.chartById.get(vatAccountId)?.number ?? null, vatMinor, netMinor);
    let steps: BookingStep[] = [];
    let viaId: string | null = null;
    let bNote: ReactNode = null;
    let fieldOfPart: ((x: BookingPart) => ReactNode) | null = null;
    let vatOfPart: ((x: BookingPart) => ReactNode) | null = null;
    let amountOfPart: ((x: BookingPart) => ReactNode) | null = null;
    let removeOfPart: ((x: BookingPart) => ReactNode) | null = null;
    if (match) bNote = t('bankInbox.link.consequence');
    else if (ignoring) bNote = t('lines.legs.ignored');
    else if (payout !== null) {
      // The payout's parts through its clearing account, grouped as its statement reads (read only, D224 point 5).
      viaId = payoutMatch?.clearingAccountId ?? null;
      // Each member leg names its own event (`eventId`), so a part never takes another event of the same amount; the
      // parts are named under `lines.part_names` as on Pendenzen (`FullLine`).
      const legs = payout.legs.map((l) => ({ accountId: l.accountId, amountMinor: l.amountMinor, taxCode: l.taxCode === '' ? null : l.taxCode, taxAmountMinor: l.taxAmountMinor ?? null, eventId: l.eventId ?? null }));
      steps = throughSteps({ legs, bankId: bankLedger, viaId, lineMinor, events: payoutMatch?.events ?? null, firstKind: 'payout', partNames: partNamesPref === 'kind' ? 'kind' : 'text' });
    } else if (p.split !== undefined && p.splitState !== null) {
      const split = p.split;
      const setLeg = (key: number, patch: Partial<SplitDraft['legs'][number]>) => p.onSplitChange({ ...split, legs: split.legs.map((l) => (l.key === key ? { ...l, ...patch } : l)) });
      steps = [
        {
          key: 'booking',
          kind: 'booking',
          parts: split.legs.map((leg, i) =>
            part({
              key: String(leg.key),
              debitId: credit ? bankLedger : leg.accountId === '' ? null : leg.accountId,
              creditId: credit ? (leg.accountId === '' ? null : leg.accountId) : bankLedger,
              grossMinor: parseMoneyInput(leg.amount) ?? 0,
              vatMinor: null,
              taxCode: leg.taxCode === '' ? null : leg.taxCode,
              edit: credit ? 'credit' : 'debit',
              index: i,
            }),
          ),
        },
      ];
      const legAt = (x: BookingPart) => (x.index === null ? undefined : split.legs[x.index]);
      fieldOfPart = (x) => {
        const leg = legAt(x);
        if (leg === undefined || x.index === null) return null;
        return accountPicker(`split-acc-${leg.key}`, t('bankInbox.split.accountOf', { n: x.index + 1 }), leg.accountId === '' ? null : leg.accountId, (id) => {
          const accountId = id.startsWith('acc:') ? id.slice('acc:'.length) : id;
          setLeg(leg.key, { accountId, taxCode: taxCodeFor(lookups, accountId, leg.taxCode) });
        }, false);
      };
      vatOfPart = (x) => {
        const leg = legAt(x);
        if (leg === undefined || x.index === null || leg.accountId === '' || !vatPickerShows(lookups, leg)) return null;
        return (
          <TaxCodeCombobox
            label={t('bankInbox.split.vatOf', { n: x.index + 1 })}
            codes={lookups.taxCodes}
            value={leg.taxCode}
            direction={credit ? 'in' : 'out'}
            humanLabels={{ date }}
            open={picker === `split-vat-${leg.key}`}
            onOpenChange={(o) => setPicker(o ? `split-vat-${leg.key}` : null)}
            onChange={(code) => setLeg(leg.key, { taxCode: code })}
            disabled={busy}
            className="bz-picker"
          />
        );
      };
      // Bank's split keeps an amount on every position (the rest is said under the booking).
      amountOfPart = (x) => {
        const leg = legAt(x);
        if (leg === undefined || x.index === null) return null;
        const parsed = parseMoneyInput(leg.amount);
        return (
          <input
            type="text"
            inputMode="decimal"
            className="bz-field t-num"
            aria-label={t('bankInbox.split.amountOf', { n: x.index + 1, party })}
            aria-invalid={parsed === null || parsed === 0 || undefined}
            value={leg.amount}
            disabled={busy}
            onChange={(e) => setLeg(leg.key, { amount: e.target.value })}
          />
        );
      };
      removeOfPart = (x) => {
        const leg = legAt(x);
        if (leg === undefined || x.index === null || split.legs.length <= 1) return null;
        return <IconButton icon="remove" small context={t('bankInbox.split.position', { n: x.index + 1 })} disabled={busy} onClick={() => p.onSplitChange({ ...split, legs: split.legs.filter((l) => l.key !== leg.key) })} />;
      };
    } else if (target === null || singleLeg !== undefined) {
      // One account: its field, its MWST code, the VAT the engine composes inside the gross.
      const accountId = singleLeg?.accountId ?? null;
      const vatPair = composed !== null && singleLeg !== undefined && singleLeg.taxCode !== '' ? legPairsOf(composed, bankLedger, null, vatIds).find((x) => x.derived) : undefined;
      const vatAccountId = vatPair === undefined ? null : credit ? vatPair.creditId : vatPair.debitId;
      steps = [
        {
          key: 'booking',
          kind: 'booking',
          parts: [
            part({
              key: 'leg-0',
              debitId: credit ? bankLedger : accountId,
              creditId: credit ? accountId : bankLedger,
              grossMinor: absAmount(line),
              vatMinor: vatPair?.minor ?? null,
              vatAccountId,
              taxCode: singleLeg?.taxCode === '' ? null : (singleLeg?.taxCode ?? null),
              edit: credit ? 'credit' : 'debit',
              index: 0,
            }),
          ],
        },
      ];
      const vatAccount = vatAccountId === null ? undefined : lookups.chartById.get(vatAccountId);
      fieldOfPart = () => accountPicker('target', t('bankInbox.row.targetLabel', { party }), accountId, onRowPick, true);
      vatOfPart = () => (singleLeg !== undefined ? vatSelect(singleLeg.taxCode, singleLeg.accountId, t('bankInbox.row.vatLabel', { party }), p.onVat, vatAccount?.number ?? null) : null);
    } else if (target?.kind === 'accounts' && target.legs.length > 1 && (target.viaAccountId ?? '') === '' && preset === null && target.settlement === undefined) {
      // D261 fix 2: several legs against the bank, read off the draft: each part with its own words and its own VAT
      // (its code, the VAT under its amount); a Sammelauftrag's creditor payments each a step. Read, as on Pendenzen:
      // a field inside "Buchung 1" would look like it changes that payment, while choosing again rebooks the whole
      // line (the rule field and Aufteilen do that, in plain sight).
      const legs = target.legs.map((l) => ({ accountId: l.accountId, amountMinor: l.amountMinor, taxCode: l.taxCode === '' ? null : l.taxCode, description: l.description ?? null }));
      const caps = compose.status === 'answered' ? compose.answer.captions.map((c) => (c !== null && c.ok ? { tax: c.tax, vatAccount: c.vatAccount } : null)) : null;
      steps = draftedSteps({ legs, bankId: bankLedger, lineMinor, captions: captionsPerLeg(legs, caps), isVatAccount: isVatLedger, codeFor: vatCodeFor });
    } else if (composed !== null) {
      // A rule, a preset, a Durchlaufkonto, an open item, a payment run: read off the engine; the first counter side
      // is the account list, so the person can choose again (as the legs above).
      viaId = target.kind === 'accounts' ? (target.viaAccountId ?? null) : target.kind === 'rule' ? (lookups.standardById.get(target.standardId)?.viaAccountId ?? null) : null;
      const canChoose = target.kind === 'accounts' || target.kind === 'open_item' || target.kind === 'payment_batch' || preset !== null;
      const parts: BookingPart[] = [];
      let fieldGiven = false;
      for (const pair of legPairsOf(composed, bankLedger, viaId, vatIds)) {
        const last = parts[parts.length - 1];
        // A VAT leg follows the leg it is the tax of: its share of that part.
        if (pair.derived && last !== undefined && last.key !== `bank-${viaId ?? ''}`) {
          // D261 fix 2 (c): the part carries the code its VAT names (never "Ohne MWST" beside a VAT figure).
          if (last.taxCode === null && pair.otherId !== null) last.taxCode = vatCodeFor(pair.otherId, pair.minor, last.grossMinor - (last.vatMinor ?? 0));
          last.vatMinor = (last.vatMinor ?? 0) + pair.minor;
          last.vatAccountId = pair.otherId;
          last.grossMinor += pair.minor;
          continue;
        }
        const side = !fieldGiven && canChoose && !pair.derived && pair.otherId !== null && pair.otherId !== viaId ? (pair.debitId === pair.otherId ? 'debit' : 'credit') : null;
        if (side !== null) fieldGiven = true;
        parts.push(part({ key: pair.key, debitId: pair.debitId, creditId: pair.creditId, grossMinor: pair.minor, vatMinor: null, taxCode: null, edit: side, index: side === null ? null : 0 }));
      }
      // D261 fix 2 (c): an input-tax line the engine did not compose next to its leg folds into its expense part.
      const own = (x: BookingPart) => (x.debitId === bankLedger || x.debitId === viaId ? x.creditId : x.debitId);
      parts.splice(0, parts.length, ...foldVatParts(parts, own, isVatLedger, vatCodeFor));
      const head = viaId !== null ? parts.findIndex((x) => x.key === `bank-${viaId ?? ''}`) : -1;
      steps =
        head === -1
          ? [{ key: 'booking', kind: 'booking', parts }]
          : [
              { key: 'step-0', kind: 'booking', parts: [parts[head] as BookingPart] },
              { key: 'step-1', kind: 'booking', parts: parts.filter((_, i) => i !== head) },
            ];
      fieldOfPart = (x) => (x.index === null ? null : accountPicker('target', t('bankInbox.row.targetLabel', { party }), null, onRowPick, true));
      if (preset !== null) bNote = null;
    } else {
      bNote = compose.status === 'failed' || compose.status === 'none' ? (book.reason ?? null) : t('lines.legs.loading');
    }
    const codeLabel = lineFactsOf(line)?.bankCode?.label;
    const rest = p.split !== undefined && p.splitState !== null ? p.splitState.rest : 0;
    const bare = (minor: number) => formatMoney(minor, line.currency).slice(line.currency.length + 1);
    bookingNode = (
      <>
        <BzBooking
          steps={steps}
          currency={line.currency}
          lineMinor={lineMinor}
          bankId={bankLedger}
          viaId={viaId}
          view={bookingView}
          accountOf={accountOf}
          taxWords={taxWords}
          {...(fieldOfPart !== null ? { fieldFor: (x: BookingPart) => (fieldOfPart as (y: BookingPart) => ReactNode)(x) } : {})}
          {...(vatOfPart !== null ? { vatFieldFor: (x: BookingPart) => (vatOfPart as (y: BookingPart) => ReactNode)(x) } : {})}
          {...(amountOfPart !== null ? { amountFor: (x: BookingPart) => (amountOfPart as (y: BookingPart) => ReactNode)(x) } : {})}
          {...(removeOfPart !== null ? { removeFor: (x: BookingPart) => (removeOfPart as (y: BookingPart) => ReactNode)(x) } : {})}
          tools={onAdd !== null ? <IconButton icon="split" small name={t('lines.legs.add')} context={t('lines.legs.addContext')} disabled={busy} onClick={onAdd} /> : null}
          note={bNote}
          singleLabel={codeLabel != null ? (locale === 'en' ? codeLabel.en : codeLabel['de-CH']) : t('lines.steps.kind.booking')}
        />
        {rest !== 0 && <span className="bz-note">{rest > 0 ? t('bankInbox.split.restShort', { amount: bare(rest) }) : t('bankInbox.split.overShort', { amount: bare(-rest) })}</span>}
        {altLine}
        {preset !== null && <PayoutComposition workspaceId={p.workspaceId} bankTxnId={line.bankTxnId} currency={line.currency} />}
        {payout !== null && <PayoutEntriesTable entries={payoutEntries} line={line} lookups={lookups} from={1} />}
      </>
    );
  }

  // --- the facts -----------------------------------------------------------------------------------------
  const files = useLinkedFiles(p.workspaceId, line);
  const lf = lineFactsOf(line);
  const full = lf?.bankText ?? lf?.additionalInfo ?? line.remittance.text ?? lf?.entryInfo ?? null;
  const instructed = lf?.instructed ?? null;
  const foreign = instructed !== null && instructed.currency !== line.currency ? instructed : null;
  const rate = lf?.exchange?.rate ?? null;
  const qr = line.remittance.referenceValue !== null && line.remittance.referenceKind !== '' && line.remittance.referenceKind !== 'NON' ? line.remittance.referenceValue : null;
  const ref = qr ?? lf?.refs.accountServicerRef ?? line.entryRef ?? lf?.refs.endToEndId ?? line.remittance.endToEndId ?? null;
  const file = files?.[0];
  const candidate = line.belegCandidates?.length === 1 ? line.belegCandidates[0]?.files[0] : undefined;
  const unread = vatCheckOf(line) === 'unread';
  // D224: the row says the bank's message (`lines.bank_text`: in readable words, or as the bank sent it); the open
  // details hold the bank's text as sent, unless the row already says it so.
  const bankWords = full === null || full.trim() === '' ? null : bankTextPref === 'raw' ? full.replace(/\s+/g, ' ').trim() : readableBankText(full, party);
  const rowText = pilot && bankWords !== null && bankWords !== '' ? bankWords : shownText;
  // D261 (judge r2): a bank text the readable words left as it was is the row's message again; the facts skip it.
  const sameWords = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
  const factsNode = (
    <BzFacts
      // Say each fact once: the bank's text only when the booking text does not already hold it.
      bankText={pilot ? (full !== null && !(bankTextPref === 'raw' && alreadySays(rowText, full)) && !sameWords(rowText, full) ? full : null) : full !== null && !alreadySays(shownText, full) ? full : null}
      {...(pilot ? { rawText: true, iban: line.counterparty.iban ?? null } : {})}
      valuta={line.valueDate !== null ? formatDate(line.valueDate) : null}
      fx={foreign === null ? null : rate !== null ? t('lines.facts.fx', { amount: formatMoney(foreign.amountMinor, foreign.currency), rate }) : formatMoney(foreign.amountMinor, foreign.currency)}
      reference={ref}
      // D216 Z4: on a phone the legs drop the bank side; the facts say it once.
      against={bankSide.kind === 'plain' ? `${bankSide.number} ${bankSide.name}`.trim() : null}
      beleg={file === undefined ? null : { name: file.filename !== '' ? file.filename : t('belegPreview.unnamed'), onOpen: () => setView(unread ? 'read' : 'full') }}
      extra={
        <>
          {p.accountName !== undefined && <span className="bz-fact">{p.accountName}</span>}
          {/* D216 W3: what the payout books, from the proposal (its members, what stays on clearing, the residual). */}
          {payoutFacts !== null && payoutFacts.membersBooked !== null && (
            <span className="bz-fact" data-payout-fact="booked">
              {t('bankInbox.payoutPlan.membersBooked', { count: payoutFacts.membersBooked })}
            </span>
          )}
          {payoutFacts !== null && payoutFacts.membersOnClearing !== null && payoutFacts.membersOnClearing > 0 && (
            <span className="bz-fact" data-payout-fact="clearing">
              {t('bankInbox.payoutPlan.membersOnClearing', { count: payoutFacts.membersOnClearing })}
            </span>
          )}
          {payoutFacts !== null && payoutFacts.residualMinor !== null && payoutFacts.residualMinor !== 0 && (
            <span className="bz-fact" data-payout-fact="residual">
              {t('bankInbox.payoutPlan.residual', { amount: formatMoney(payoutFacts.residualMinor, line.currency) })}
            </span>
          )}
          {/* The one captured receipt that fits: its name as a quiet value, a click assigns it (no "Zuordnen" link). */}
          {file === undefined && candidate !== undefined && p.onAssignCandidate !== null && (
            <span>
              <Tooltip content={t('bankInbox.inline.assignCandidate')}>
                <button type="button" className="bz-qv" onClick={p.onAssignCandidate}>
                  {candidate.filename ?? t('belegPreview.unnamed')}
                </button>
              </Tooltip>
            </span>
          )}
        </>
      }
    />
  );

  // D271: the receipt column's mark: the receipts attached, those the pending Vorschlag attaches on confirming, a
  // fitting one found, or one missing. Where the column shows, the older paperclip after the name gives way to it.
  const receiptColumn = useBzReceipt();
  const coming = attachIdsOf(p.vorschlag?.payload);
  const receiptState = receiptStateOf({ attached: line.receiptCount, coming: coming.length, candidates: line.belegCandidates?.length ?? 0,
    missing: receiptMissing({ state: line.state, needsReceipt, needsYou: p.needsYou === true, amountMinor: line.amountMinor }),
  });
  const receiptNode = (
    <ReceiptMark
      state={receiptState}
      onAttach={p.canAttach ? p.onAttach : null}
      onAssignCandidate={p.onAssignCandidate}
      peek={() => <LineReceiptPeek workspaceId={p.workspaceId} line={line} coming={coming} />}
    />
  );
  const drop = useRowDrop(p.onDropFiles);
  const box = (
    <label className="check-cell">
      <input type="checkbox" checked={p.picked} onChange={p.onTogglePick} aria-label={t('bankInbox.pick.row', { party, amount: formatMoney(line.amountMinor, line.currency) })} />
    </label>
  );
  return (
    <>
      <BzLine
        id={line.bankTxnId}
        open={open}
        current={p.selected && p.inArea === true}
        onToggle={p.onToggle}
        date={bzListDate(lineDate(line), p.listDate ?? 'short')}
        party={party}
        // A refused line says its cause while it is closed (a batch leaves its lines closed); open, the strip does.
        state={p.selected ? null : p.refusal}
        partyMark={
          duplicate !== null ? (
            <span className="bank-dup-mark" role="img" aria-label={t('bankInbox.duplicate.mark')} data-duplicate="">
              <StatusWarnGlyph size={16} />
            </span>
          ) : undefined
        }
        hint={
          needsReceipt && !receiptColumn && (!open || p.rareMode === 'menu' || pilot) ? (
            <Tooltip content={t('lines.act.attachMissing')}>
              <span className="bz-hint" role="img" aria-label={t('lines.act.attachMissing')}>
                {/* D224: the warn paperclip, the Pendenzen line's mark for a missing Beleg. */}
                {pilot ? <AttachGlyph size={16} /> : <StatusWarnGlyph size={16} />}
              </span>
            </Tooltip>
          ) : undefined
        }
        text={rowText}
        books={books}
        amountMinor={line.amountMinor}
        currency={line.currency}
        // D215 (picker B): every surface shows the line's currency beside its amount, one rule everywhere.
        box={box}
        acts={acts}
        receipt={receiptNode}
        textField={textField}
        ruleField={ruleField}
        facts={
          <>
            {factsNode}
            {/* D224: the rare actions as icons under the details, Agent fragen among them (the Pendenzen line). */}
            {pilot ? p.rareMode !== 'menu' && <BzRareIcons mode="icons" agentIcon actions={rare} /> : (p.rarePlace ?? 'actions_column') === 'bottom_left' && <BzRareIcons mode={p.rareMode} actions={rare} />}
          </>
        }
        // D216 Z2 B: the rare actions in the actions column, under the row's buttons at the last leg.
        rare={!pilot && (p.rarePlace ?? 'actions_column') === 'actions_column' && p.rareMode === 'icons' ? <BzRareIcons mode="icons" actions={rare} /> : null}
        // A42 section 19: the chooser stands above the booking; until a person answered it there is no booking to show.
        legs={
          p.panel !== null ? null : chooser !== null ? (
            <>
              {chooser}
              {target !== null || payoutAsk?.saidNone === true ? (pilot ? bookingNode : legs) : null}
            </>
          ) : pilot ? bookingNode : legs
        }
        stable={pilot}
        detailsPlace={detailsPlace}
        below={
          <>
            {ruleAsk !== null && (p.onSaveRuleWithNote !== undefined && p.onSaveRuleWithNote !== null) && (
              // D216 W6: the comment to the agent before the rule is saved; the rule editor's own field and words.
              <div className="bz-rulenote" role="group" aria-label={t('lines.rule.new')}>
                <input
                  type="text"
                  className="bz-field"
                  aria-label={t('attention.line.comment')}
                  placeholder={t('attention.line.comment')}
                  value={ruleAsk}
                  maxLength={500}
                  disabled={busy}
                  onChange={(e) => setRuleAsk(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setRuleAsk(null);
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      p.onSaveRuleWithNote?.(ruleAsk, rulePin);
                      setRuleAsk(null);
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={busy}
                  onClick={() => {
                    p.onSaveRuleWithNote?.(ruleAsk, rulePin);
                    setRuleAsk(null);
                  }}
                >
                  {t('lines.rule.saveNow')}
                </button>
                <IconButton icon="close" small context={t('lines.rule.new')} onClick={() => setRuleAsk(null)} />
              </div>
            )}
            {p.question}
            {p.panel}
            {p.refusal}
          </>
        }
        // D216 Z7: a draft whose rule changed since the proposal says so once: a glyph before the date (or the word
        // after the account, `lines.stale_mark`), never a second line.
        stale={(p.vorschlag?.changedSinceProposal === true && draft?.source === 'agent') || ruleGone ? t('lines.stale') : null}
        busy={busy}
        fresh={p.fresh ?? false}
        data={{
          'data-picked': p.picked ? 'true' : undefined,
          'data-just-committed': p.justCommitted === true ? '' : undefined,
          'data-duplicate': duplicate !== null ? 'true' : undefined,
          'data-drop': drop.over ? 'true' : undefined,
          ...(p.fresh === true ? { 'data-fresh': 'true' } : {}),
        }}
        dropHandlers={drop.handlers as Record<string, unknown>}
        ariaLabel={party}
        openLabel={t('lines.open')}
      />
      {file !== undefined && (
        <Modal open={view !== 'none'} onClose={() => setView('none')} title={file.filename !== '' ? file.filename : t('belegPreview.unnamed')} closeLabel={t('bankInbox.panel.close')}>
          {view === 'read' ? p.reader : <BelegPreview workspaceId={p.workspaceId} files={files ?? []} />}
        </Modal>
      )}
    </>
  );
}

/** The closed row of a line decided a moment ago (still in the open tab until the list reloads). */
export function BankLedgerDecided({ line, summary, undoLabel, canUndo, onUndo }: { line: BankInboxLine; summary: string; undoLabel: string; canUndo: boolean; onUndo: () => void }) {
  const t = useT();
  const party = partyOf(t, line);
  return (
    <BzLine
      id={line.bankTxnId}
      open={false}
      onToggle={() => {}}
      date={bzListDate(lineDate(line))}
      party={party}
      text={line.remittance.text ?? ''}
      books={{ words: summary, source: null }}
      amountMinor={line.amountMinor}
      currency={line.currency}
      box={<span aria-hidden="true" />}
      acts={canUndo ? <IconButton icon="restore" small name={undoLabel} context={party} onClick={onUndo} /> : null}
      ariaLabel={party}
    />
  );
}
