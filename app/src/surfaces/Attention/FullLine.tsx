/**
 * D215 points 1, 2, 6 and 8 (owner, 20.11.2026): THE PENDENZEN LINE IS THE BUCHUNGSZEILE (`attention.open_line =
 * full`, the default), on Pendenzen and on the Übersicht's Vorschläge card, the same line Bank draws.
 *
 *  - CLOSED: the date, the counterparty, the booking text in full ink, what it books (the rule's name by
 *    `bank.rule_name`, else the agent's account, one source glyph), the signed amount; the actions column holds
 *    Ablehnen (while the agent's draft stands as drafted), the star only under `lines.rule_save = star`, the check
 *    (Freigeben, or Buchen once anything changed) and Mehr.
 *  - OPEN: the booking text as its field and the rule dropdown on the row line; the legs under it (Soll | Haben |
 *    MWST | Betrag, read off the engine's own composition, `compose_entry`), the counter account and its MWST as
 *    fields, a plus in a ring to split; the facts and the rare actions on the left (`lines.rare_actions`).
 *  - EVERY ACTION OF A BANK LINE, on the verbs that exist, never a door to Bank (D215 point 6): another rule
 *    (`{kind:'rule'}`), Aufteilen (several legs), offene Rechnung (in the account list), Abgleichen (a posted
 *    entry), Ignorieren (one click, the workspace's default reason), Beleg anhängen, Agent fragen. What each one
 *    sends is `openLineCommit.ts` (`LineCommit.target`), reviewed as the money path.
 *  - Nothing changes a rule silently: "Neue Regel aus dieser Zeile" is offered only on a one-account booking and
 *    names the rule it would replace; it rides the D208 star path (slot read first, confirm by name).
 *
 * A Vorschlag that is no bank booking keeps the same closed row and opens to its read-only words.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { formatDate, formatMoney, useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useCan, useCapabilities } from '../../lib/capabilities';
import { usePref } from '../../lib/prefs';
import { useKeyboardOptional } from '../../app/keyboard';
import { IconButton } from '../../components/IconButton';
import { Select, type SelectGroup } from '../../components/Select';
import { Status } from '../../components/Status';
import { Tooltip } from '../../components/Tooltip';
import { ArrowAnGlyph, PercentGlyph, StatusWarnGlyph, VOCABULARY } from '../../components/icons';
import { taxCodeFieldName } from '../../components/TaxCodeCombobox';
import {
  BzFacts,
  BzFieldTip,
  BzLegs,
  BzLine,
  BzMoreMenu,
  BzRareIcons,
  BzRuleSelect,
  RULE_NEW,
  RULE_NONE,
  RULE_SOURCE,
  alreadySays,
  bzFigure,
  bzListDate,
  useBzLook,
  useBzNarrow,
  useBzReceipt,
  useBzRoom,
  type BzBooks,
  type BzSource,
  type BzLeg,
  type BzRareAction,
  type BzSide,
} from '../../components/Buchungszeile/Buchungszeile';
import { legPairsOf, netOn } from '../../components/Buchungszeile/legs';
import { BzBooking, useBookingView } from '../../components/Buchungszeile/BzBooking';
import { captionsPerLeg, draftedSteps, foldVatParts, inputTaxCodeFor, readableBankText, stepEditSide, stepSide, stepTaxCode, throughSteps, withPartEdits, type BookingPart, type BookingStep, type DraftedLeg, type PartEdit, type PayoutEventFact } from '../../components/Buchungszeile/steps';
import { ruleColumnWords, ruleDisplayName, ruleHintWords, ruleMatchWords, type RuleShape } from '../../components/Buchungszeile/ruleEffect';
import { RejectControl } from '../Agent/RejectControl';
import { staleKeys } from '../Agent/model';
import { VorschlagBelege, useBelegOpen } from '../Agent/VorschlagBelege';
import { ReceiptMark } from '../../components/Buchungszeile/ReceiptMark';
import { attachIdsOf, receiptMissing, receiptStateOf } from '../../components/Buchungszeile/receipt';
import type { BankInboxLine, ChartAccount } from '../Bank/model';
import { VAT_ACCOUNT_NUMBERS, parseMoneyInput } from '../Bank/model';
import { lineFactsOf } from '../Bank/statementFacts';
import { useTargetCompose } from '../Bank/useBankCompose';
import { previewLinesOf, vatAccountIdsOf } from '../Bank/bankCompose';
import { useLedgerLines } from '../Bank/panelData';
import { draftLegs, isRevenueNumber, type LineContext, type RuleInfo } from './lineContext';
import { Departures, departsId, departuresOf } from './Departures';
import { accountGroups, type LineCommit, type LineTarget, type PendenzLineProps } from './PendenzLine';
import { draftedOverridesOf, mergedPayoutOverrides, previewOverrideRefusal, sameOverrides, withPayoutOverrides } from './payoutOverrides';
import { refusalText } from '../../components/states/refusalText';

const AttachGlyph = VOCABULARY.attach.glyph;

const rec = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);


/** One position of the person's booking: its account and code, and (after the first) its gross amount as typed. */
interface Pos {
  key: number;
  accountId: string | null;
  taxCode: string | null;
  amount: string;
}

type Mode = 'draft' | 'rule' | 'legs' | 'item' | 'entry';

let nextKey = 1;
const newKey = () => (nextKey += 1);

/** The account the chart holds under this id or number. */
function chartAccount(chart: readonly ChartAccount[], id: string | null): ChartAccount | undefined {
  return id === null ? undefined : chart.find((a) => a.id === id || a.number === id);
}

/** A rule as its names are made of it (D215 point 3). */
function shapeOf(rule: RuleInfo): RuleShape {
  return {
    outcome: rule.outcome,
    legs: rule.legs.map((l, i) => ({ accountId: l.accountId, taxCode: l.taxCode, accountNumber: rule.legNames[i]?.accountNumber ?? '', accountName: rule.legNames[i]?.accountName ?? '' })),
    viaAccountId: rule.viaAccountId,
    label: rule.label,
    counterpartyLabel: rule.counterpartyLabel,
    direction: rule.direction,
    matchText: rule.matchText,
  };
}

export function PendenzFullLine({
  action,
  facts,
  source,
  hint = false,
  onAttach,
  box,
  busy = false,
  offers = { approve: true, reject: true },
  onApprove,
  onReject,
  onStar,
  starReplaces = null,
  approveLabel,
  rejectLabel,
  open,
  onOpenChange,
  openLine,
  detailSlot,
  status = null,
  recovery = null,
  staleText,
  rowRef,
  rowTabIndex,
  current = false,
  onRowFocus,
  onRowKeyDown,
  pilot = false,
  card = false,
}: PendenzLineProps) {
  const { t, locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const keyboard = useKeyboardOptional();
  const navigate = useNavigate();
  const look = useBzLook();
  // D216 Z3 B: on a phone line 2 holds only the check and Mehr; Ablehnen moves into Mehr.
  const narrow = useBzNarrow();
  const [ruleSavePref, , ruleSaveMeta] = usePref<string>('lines.rule_save');
  // UI pilot: the person's view of the open booking (each a setting, the owner's pick the default).
  const [multiPref] = usePref<string>('lines.multi_view');
  const [startPref] = usePref<string>('lines.multi_start');
  const [allPlacePref] = usePref<string>('lines.multi_all_place');
  const [partFieldsPref] = usePref<string>('lines.part_fields');
  const [vatMarkPref] = usePref<string>('lines.vat_mark');
  const [namesPref] = usePref<string>('lines.account_names');
  const [detailsPref] = usePref<string>('lines.details_place');
  const [bankTextPref] = usePref<string>('lines.bank_text');
  const [partNamesPref] = usePref<string>('lines.part_names');
  const bookingView = useBookingView(multiPref, startPref, partFieldsPref, vatMarkPref, namesPref, allPlacePref);
  const detailsPlace: 'left' | 'right' | 'top' = detailsPref === 'right' || detailsPref === 'top' ? detailsPref : 'left';
  const [ruleNamePref] = usePref<string>('bank.rule_name');
  // D216 Z2 (`lines.rare_place`, with D215's `lines.rare_actions`): icons in the actions column by default.
  const rareMode = look.rare === 'menu' ? 'menu' : 'icons';
  const starMode = ruleSavePref === 'star';
  // UI pilot, side-by-side round 1 (item 8): on Pendenzen the pick shows the star ("Freigeben und künftig automatisch")
  // on every line without a rule AND keeps "Neue Regel" in the rule list. It is Pendenzen's reading of
  // `lines.rule_save` while a person keeps its default; `star` shows it too.
  const pilotStar = pilot && (starMode || ruleSaveMeta.isDefault);
  const whoami = useCapabilities().whoami;
  const isDraftingActor = whoami?.actor === action.actor;
  const canDecide = useCan('manage_agent_dial') && !isDraftingActor;
  const stale = action.changedSinceProposal === true;
  const fileRef = useRef<HTMLInputElement | null>(null);
  const beleg = useBelegOpen(action.actionId);

  const ctx: LineContext | null = openLine?.context ?? null;
  const bankTxnId = openLine?.bankTxnId ?? str(action.payload.bankTxnId);
  const booking = openLine !== null && (openLine.readback === undefined || openLine.readback === null) && action.actionTool === 'book_bank_line' && bankTxnId !== null;
  const inboxLine: BankInboxLine | undefined = bankTxnId === null ? undefined : ctx?.inbox.get(bankTxnId);
  const bankLedger = inboxLine === undefined ? null : (ctx?.bankLedgers.get(inboxLine.bankAccountId) ?? null);
  const chart = ctx?.chart ?? openLine?.chart ?? [];
  const taxCodes = ctx?.taxCodes ?? openLine?.taxCodes ?? [];
  const accountOf = (id: string) => {
    const a = chartAccount(chart, id);
    return a === undefined ? undefined : { number: a.number, name: a.name };
  };
  const taxKind = (code: string) => taxCodes.find((c) => c.code === code)?.kind;
  const lineMinor = facts.amountMinor ?? inboxLine?.amountMinor ?? 0;
  const gross = Math.abs(lineMinor);
  const incoming = lineMinor > 0;
  const currency = facts.currency;
  const draftTarget = rec(action.payload.target);
  const draftRuleId = draftTarget.kind === 'rule' ? str(draftTarget.standardId) : null;
  const drafted = draftLegs(action);
  const leg = openLine?.leg ?? null;

  // --- the person's booking ----------------------------------------------------------------------------
  const initialPos = (): Pos[] => (leg === null ? [] : [{ key: newKey(), accountId: leg.accountId, taxCode: leg.taxCode, amount: '' }]);
  const [text, setText] = useState(openLine?.text ?? '');
  const [mode, setMode] = useState<Mode>('draft');
  const [pos, setPos] = useState<Pos[]>(initialPos);
  const [ruleId, setRuleId] = useState<string | null>(null);
  const [noRule, setNoRule] = useState(false);
  const [ruleNew, setRuleNew] = useState(false);
  // D216 W6 (`lines.rule_note = ask`): the comment to the agent a new rule from this line carries; it starts with the
  // comment of the rule it adapts, and only an edited one is sent (critic D208 LOW-2).
  const [ruleNotePref] = usePref<string>('lines.rule_note');
  const [note, setNote] = useState<string | null>(null);
  const [itemId, setItemId] = useState<string | null>(null);
  const [entry, setEntry] = useState<{ id: string; date: string } | null>(null);
  const [linking, setLinking] = useState(false);
  const [payout, setPayout] = useState(false);
  // UI pilot: the payout's clearing account and composition, for its steps (null: not read, or no payout).
  const [payoutMatch, setPayoutMatch] = useState<{ clearingAccountId: string | null; events: PayoutEventFact[] | null } | null>(null);
  // UI pilot unit 2: the payout parts the person books on another account or MWST code, keyed by the leg's index.
  const [payoutEdits, setPayoutEdits] = useState<ReadonlyMap<number, PartEdit>>(() => new Map());

  // The draft's leg can arrive after the row mounted (the drafted payload is read after the list): the line takes
  // it as its first position while nothing was changed yet, and always while it is closed.
  useEffect(() => {
    if (leg === null) return;
    if (!open || (mode === 'draft' && pos.length === 0)) setPos(initialPos());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leg?.accountId, leg?.taxCode]);

  // Opening starts from the booking text as it stands now (the drafted payload may have arrived after the row).
  useEffect(() => {
    if (open) setText(openLine?.text ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  // A text that arrives while the line is open fills only a field the person has not typed in.
  useEffect(() => {
    if (open && text === '' && (openLine?.text ?? '') !== '') setText(openLine?.text ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openLine?.text]);

  // Closing the line drops what was not committed: it opens again on the agent's draft.
  useEffect(() => {
    if (open) return;
    setText(openLine?.text ?? '');
    setMode('draft');
    setPos(initialPos());
    setRuleId(null);
    setNoRule(false);
    setRuleNew(false);
    setItemId(null);
    setEntry(null);
    setLinking(false);
    setNote(null);
    setPayoutEdits(new Map());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Critic N1: the payout answer arrives after the line opened; what was chosen before it (an account, a split, an
  // item, a rule, a match, a new rule) would survive the fields that disappear and be booked. It is dropped: a payout
  // line is approved as drafted or ignored (D215 point 7).
  useEffect(() => {
    if (!payout) return;
    setMode('draft');
    setPos(initialPos());
    setRuleId(null);
    setNoRule(false);
    setRuleNew(false);
    setItemId(null);
    setEntry(null);
    setLinking(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payout]);

  // D208 point 10: a payout line (a processor's payout to the clearing account) is checked once, on open.
  useEffect(() => {
    if (!open || !incoming || bankTxnId === null || workspaceId === null || !booking) return undefined;
    let live = true;
    void (async () => {
      try {
        const res = await client.call('settlement_payout_for_bank_line', { workspaceId, bankTxnId });
        if (!live || isErr(res.body)) return;
        const matches = (res.body as { matches?: unknown }).matches;
        setPayout(Array.isArray(matches) && matches.length > 0);
        const m = Array.isArray(matches) && matches.length === 1 ? rec(matches[0]) : null;
        if (m !== null) {
          const events = rec(m.composition).events;
          setPayoutMatch({
            clearingAccountId: str(m.clearingAccountId),
            events: Array.isArray(events)
              ? events.flatMap((e) => {
                  const x = rec(e);
                  return typeof x.kind === 'string' && typeof x.amountMinor === 'number'
                    ? [{ eventId: str(x.eventId), kind: x.kind, amountMinor: x.amountMinor, vatMinor: typeof x.vatMinor === 'number' ? x.vatMinor : null, invoiceNumber: str(x.invoiceNumber), description: str(x.description), day: str(x.day) }]
                    : [];
                })
              : null,
          });
        }
      } catch {
        // No feed, no warning: the warning only ever adds a fact.
      }
    })();
    return () => {
      live = false;
    };
  }, [client, bankTxnId, incoming, workspaceId, open, booking]);

  const edit = () => openLine?.onEdit?.();
  const textChanged = openLine !== null && openLine.text !== null && text.trim() !== openLine.text.trim() && text.trim() !== '';
  const first = pos[0];
  const legChanged = mode === 'draft' && leg !== null && first !== undefined && (first.accountId !== leg.accountId || (first.taxCode ?? null) !== (leg.taxCode ?? null));

  // UI pilot unit 2: a payout booked with all its parts (the engine's plan), and what the person changed on its parts.
  const payoutPlanLegs = Object.keys(rec(draftTarget.settlement)).length > 0 && Array.isArray(draftTarget.legs)
    ? (draftTarget.legs as unknown[]).map((l) => ({ accountId: str(rec(l).accountId) ?? '' }))
    : null;
  // D221 (critic r1 CR-2): the drafted target may already move parts (a payout rule's kept account changes); the
  // person's edits are merged over them per part, and only a list that differs from the drafted one is a change.
  const draftedPayoutOverrides = payoutPlanLegs === null ? [] : draftedOverridesOf(draftTarget);
  const payoutOverrides = payoutPlanLegs === null || mode !== 'draft' ? draftedPayoutOverrides : mergedPayoutOverrides(payoutPlanLegs, draftedPayoutOverrides, payoutEdits);
  const payoutChanged = payoutPlanLegs !== null && mode === 'draft' && !sameOverrides(payoutOverrides, draftedPayoutOverrides);

  // The positions of a split, with the first holding what the others leave (gross, positive Rappen).
  const splitLegs = useMemo(() => {
    if (mode !== 'legs') return null;
    let others = 0;
    const amounts = pos.map((p, i) => {
      if (i === 0) return 0;
      const v = parseMoneyInput(p.amount);
      others += v ?? 0;
      return v;
    });
    const rest = gross - others;
    const legs = pos.map((p, i) => ({ accountId: p.accountId ?? '', taxCode: p.taxCode, amountMinor: i === 0 ? rest : (amounts[i] ?? 0) }));
    const complete = legs.every((l) => l.accountId !== '' && Number.isSafeInteger(l.amountMinor) && l.amountMinor > 0) && amounts.slice(1).every((a) => a !== null && a > 0);
    return { legs, rest, complete };
  }, [mode, pos, gross]);

  const rule = ruleId === null ? undefined : ctx?.rules.get(ruleId);
  const target: LineTarget | undefined =
    mode === 'rule' && ruleId !== null && ruleId !== draftRuleId
      ? rule?.outcome === 'ignore'
        ? // Critic F5: the rule's own reason and note; none, and the engine applies the workspace default.
          { kind: 'ignore', ...(rule.ignoreReason !== null ? { reason: rule.ignoreReason } : {}), ...(rule.ignoreNote !== null ? { note: rule.ignoreNote } : {}), standardId: ruleId }
        : { kind: 'rule', standardId: ruleId }
      : mode === 'legs' && splitLegs !== null
        ? { kind: 'accounts', legs: splitLegs.legs.map((l) => ({ accountId: l.accountId, taxCode: l.taxCode, amountMinor: l.amountMinor })) }
        : mode === 'item' && itemId !== null
          ? { kind: 'open_item', documentId: itemId }
          : mode === 'entry' && entry !== null
            ? { kind: 'existing_entry', entryId: entry.id }
            : undefined;
  // D215 point 6 (review item 3): a changed draft (`changedSinceProposal`) cannot be approved, and the line never
  // routes away for it: its check books the person's own booking, the draft's booking as it stands (book_bank_line,
  // which closes the draft as decided), exactly as Bank's check does.
  // Critic L1: only a bank booking can be booked by the person; a changed Vorschlag of any other kind stays inert,
  // its reason on hover, with its way on (the recovery link the engine offers).
  const staleBlocked = stale && !booking;
  const untouched = !textChanged && !legChanged && !payoutChanged && target === undefined && !ruleNew;
  const changed = (stale && booking) || textChanged || legChanged || payoutChanged || target !== undefined;
  const dirty = changed || ruleNew;
  const blocked = (mode === 'legs' && splitLegs !== null && !splitLegs.complete) || (mode === 'draft' && leg !== null && first?.accountId === null);
  const blockedWhy = mode === 'legs' ? t('bankInbox.book.why.amount') : t('lines.chooseAccount');

  const commit = (rowStar: boolean) => {
    if (openLine === null) return;
    const finalText = text.trim() === '' ? (openLine.text ?? '').trim() : text.trim();
    const v: LineCommit = {
      text: finalText,
      // Critic F1: an explicit null ("Ohne MWST") is the person's choice, never replaced by the draft's code.
      accountId: first !== undefined ? first.accountId : (leg?.accountId ?? null),
      taxCode: first !== undefined ? first.taxCode : (leg?.taxCode ?? null),
      changed,
      textChanged,
      // Critic W8 HIGH: only the draft's own booking (its legs, or its own rule) counts as unchanged legs; any other
      // mode, even one still without a target, refuses the text-only approval.
      legChanged: legChanged || payoutChanged || (mode !== 'draft' && !(mode === 'rule' && ruleId === draftRuleId)),
      // A chosen booking saves no rule (openLineCommit refuses to); the star rides the one-account booking only.
      star: target === undefined && (rowStar || ruleNew),
      // D216 W6: the comment rides the new rule only, and only when the person wrote one.
      note: target === undefined && (rowStar || ruleNew) && note !== null ? note.trim() : undefined,
      ...(target !== undefined ? { target } : {}),
      // UI pilot unit 2: the payout parts on another account or code, as the drafted target's overrides.
      ...(payoutChanged && target === undefined ? { payoutOverrides } : {}),
    };
    openLine.onCommit(v);
  };
  const approveRow = () => {
    if (((open && dirty) || (stale && booking)) && openLine !== null) commit(false);
    else onApprove();
  };
  const ignoreNow = () => {
    if (openLine === null || !booking) return;
    // Critic F6: no reason chosen, none sent: the engine applies the workspace's bank.ignore_default_reason, so the
    // click never waits for the Studio to read it and never sends a stale copy.
    openLine.onCommit({ text: (openLine.text ?? '').trim(), accountId: null, taxCode: null, changed: true, textChanged: false, legChanged: false, star: false, note: undefined, target: { kind: 'ignore' } });
  };

  // --- the compose: the legs as the engine would book them ----------------------------------------------
  const composeBody: Record<string, unknown> | null = !booking
    ? null
    : mode === 'rule' && ruleId !== null
      ? rule?.outcome === 'ignore'
        ? null
        : { kind: 'rule', standardId: ruleId, asks: {} }
      : mode === 'legs'
        ? splitLegs !== null && splitLegs.complete
          ? { kind: 'accounts', legs: splitLegs.legs.map((l) => ({ accountId: l.accountId, amountMinor: l.amountMinor, ...(l.taxCode !== null && l.taxCode !== '' ? { taxCode: l.taxCode } : {}) })) }
          : null
        : mode === 'item' && itemId !== null
          ? { kind: 'open_item', documentId: itemId }
          : mode === 'entry'
            ? null
            : leg !== null && first !== undefined && first.accountId !== null
              ? { kind: 'accounts', legs: [{ accountId: first.accountId, amountMinor: gross, ...(first.taxCode !== null && first.taxCode !== '' ? { taxCode: first.taxCode } : {}) }] }
              : Object.keys(draftTarget).length > 0
                ? withPayoutOverrides(draftTarget, payoutOverrides)
                : null;
  const compose = useTargetCompose(workspaceId ?? '', bankTxnId ?? '', open && workspaceId !== null && bankTxnId !== null ? composeBody : null, { debounceMs: 200 });
  // Critic F5: the engine refuses the person's payout overrides (its preview runs the booking): the part says why and
  // Buchen stays disabled with that reason, never a booking that can only fail.
  const payoutRefusal = payoutChanged && compose.status === 'answered' ? previewOverrideRefusal(compose.answer, payoutOverrides) : null;
  const payoutWhy = payoutRefusal === null ? null : refusalText(t, payoutRefusal.error, { own: 'lines.steps.refusal' });
  const composed = compose.status === 'answered' && compose.answer.composed ? previewLinesOf(compose.answer) : null;
  const vatIds = compose.status === 'answered' ? vatAccountIdsOf(compose.answer) : new Set<string>();

  // --- words -------------------------------------------------------------------------------------------
  const ruleOptions = useMemo(() => {
    if (ctx === null || bankTxnId === null) return [];
    const ids = ctx.lines.get(bankTxnId)?.ruleIds ?? [];
    return ids.flatMap((id) => {
      const r = ctx.rules.get(id);
      return r === undefined ? [] : [{ id, rule: r, name: ruleDisplayName(t, ruleNamePref, shapeOf(r), accountOf, taxKind), match: ruleHintWords(t, ruleNamePref, shapeOf(r), accountOf, taxKind) }];
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctx, bankTxnId, ruleNamePref, t]);
  // Critic D215 M1: a changed draft is never credited to a rule (the rule may have changed under it): the line shows
  // the draft's own booking, which is what Buchen books; the person can pick the current rule in the dropdown.
  const sourceRule = source?.kind === 'rule' && !stale ? source.rule : null;
  const shownSource: BzSource = stale && source?.kind === 'rule' ? (action.actor !== 'system' && action.actor !== '' ? 'agent' : null) : source?.kind === 'agent' ? 'agent' : null;
  // D262 round 3, item 1 (`lines.account_room`): in the row's "Buchen auf" column a one-account rule shows its account.
  const room = useBzRoom();
  const sourceRuleColumn = sourceRule === null ? null : ruleColumnWords(t, ruleNamePref, shapeOf(sourceRule), accountOf, taxKind, room);

  // UI pilot, side-by-side round 1 (item 4): where a proposal without a rule comes from, in words and with its own
  // glyph: a payout's statement ("Auszahlung Zahlfix"), an open invoice ("Rechnung R-2026-041"), or the agent.
  const settlementRef = rec(draftTarget.settlement);
  const payoutDraft = Object.keys(settlementRef).length > 0;
  // The counterparty as the row names it ("Zahlfix"); the processor's key ("zahlfix") only when the row has no name.
  const payoutName = t('lines.source.payoutName', { processor: facts.subject.trim() !== '' ? facts.subject : (str(settlementRef.processor) ?? '') });
  const itemDoc = draftTarget.kind === 'open_item' ? str(draftTarget.documentId) : null;
  const itemNumber = itemDoc === null ? null : (ctx?.invoices.find((i) => i.documentId === itemDoc)?.number ?? ctx?.bills.find((b) => b.vendorBillId === itemDoc)?.reference ?? null);
  const itemName = itemNumber !== null ? t('lines.source.itemName', { number: itemNumber }) : null;
  const booksRaw: BzBooks = ((): BzBooks => {
    if (sourceRule !== null && sourceRuleColumn !== null) return { ...sourceRuleColumn, source: 'rule', sourceTip: t('lines.rule.ruleTip', { match: ruleMatchWords(t, sourceRule) }) };
    if (pilot && payoutDraft && !stale) return { words: payoutName, source: 'payout', sourceTip: t('lines.source.payout') };
    if (pilot && itemDoc !== null && !stale) return { words: itemName ?? facts.kind, source: 'item', sourceTip: t('lines.source.item') };
    // A rule the draft names that is no longer live (it changed since): said so, in the same words as Bank (never the
    // old rule's accounts, which would no longer be what it books).
    // D216 Z7: the cell shows an account (the engine's proposal for the line now); "changed" is the glyph's alone.
    if (draftRuleId !== null && ctx !== null && bankTxnId !== null && ctx.lines.has(bankTxnId) && !ctx.rules.has(draftRuleId)) {
      const now = rec(inboxLine?.proposal?.target ?? null);
      const legsNow = Array.isArray(now.legs) ? (now.legs as unknown[]).map(rec) : [];
      const a = now.kind === 'accounts' && legsNow.length === 1 ? chartAccount(chart, str(legsNow[0]?.accountId)) : undefined;
      return a !== undefined ? { code: a.number, words: a.name, source: shownSource } : { words: t('lines.chooseAccount'), source: shownSource, empty: true };
    }
    if (drafted !== null && drafted.length === 1) {
      const a = chartAccount(chart, drafted[0]?.accountId ?? null);
      if (a !== undefined) return { code: a.number, words: a.name, source: shownSource };
    }
    if (drafted !== null && drafted.length > 1) {
      return { words: t('lines.rule.effectMany', { count: new Set(drafted.map((d) => d.accountId)).size + (str(draftTarget.viaAccountId) !== null ? 1 : 0) }), source: shownSource };
    }
    return { words: facts.kind, source: shownSource };
  })();
  // D216 W8: the field shows what approving posts (\`postsText\`); the agent's own text stays its proposal, said in
  // the hover of its glyph.
  const agentText = typeof action.postsText === 'string' && typeof action.payload.text === 'string' && action.payload.text.trim() !== action.postsText.trim() ? action.payload.text : null;
  const books: BzBooks = agentText !== null && booksRaw.source === 'agent' ? { ...booksRaw, sourceTip: t('lines.source.agentText', { text: agentText }) } : booksRaw;
  // Say each fact once: a text that only repeats what the line books (a rule proposal's words) is not shown twice.
  const ownText = openLine?.text ?? (typeof action.payload.text === 'string' ? action.payload.text : (action.lineFacts?.text ?? ''));
  // UI pilot: the row says the bank's message (`lines.bank_text`: in readable words, or as the bank sent it); the
  // booking text is the open line's field.
  const inboxFacts = inboxLine === undefined ? null : lineFactsOf(inboxLine);
  const rawBank = inboxFacts?.bankText ?? inboxFacts?.additionalInfo ?? inboxLine?.remittance.text ?? action.lineFacts?.text ?? null;
  const bankWords = rawBank === null || rawBank.trim() === '' ? null : bankTextPref === 'raw' ? rawBank.replace(/\s+/g, ' ').trim() : readableBankText(rawBank, facts.subject);
  const rowText = pilot && booking && bankWords !== null && bankWords !== '' ? bankWords : ownText.trim() === books.words.trim() ? '' : ownText;

  // --- the actions column ------------------------------------------------------------------------------
  const asDrafted = untouched;
  const commitName = (open && dirty) || (stale && booking) ? (target?.kind === 'ignore' ? t('lines.act.ignoreRule') : target?.kind === 'existing_entry' ? t('lines.act.match') : t('attention.line.book')) : (approveLabel ?? t('attention.line.approve'));
  const commitInert = busy || (open && (blocked || payoutWhy !== null)) || staleBlocked;
  // The rule star (critic F8: a chosen booking saves no rule; critic N2, D221: a payout line's star saves its source's
  // payout rule, only for the drafted payout). On the Übersicht card it is an entry of Mehr (D261 fix 3).
  const starOffer =
    (pilot ? pilotStar && sourceRule === null : starMode) && offers.approve && !stale && (!payout || payoutDraft) && target === undefined && (onStar !== undefined || (open && openLine?.starOffered === true && mode === 'draft'));
  const starName = starReplaces !== null ? t('attention.line.approveAndReplace', { name: starReplaces }) : open && openLine?.replaces != null ? t('attention.line.replacesRule', { name: openLine.replaces }) : t('attention.line.approveAndRule');
  const starPress = () => {
    if (busy) return;
    // D221: a payout whose parts the person moved books those moves first, then saves its rule from them.
    if (open && (openLine?.starOffered === true || (payoutDraft && payoutChanged))) commit(true);
    else onStar?.();
  };
  let acts: ReactNode;
  if (status?.tone === 'running') {
    acts = (
      <span className="pl-hint-word" role="status">
        {status.text}
      </span>
    );
  } else if (status?.tone === 'ok') {
    acts = <Status kind="success" label={status.text} />;
  } else if (canDecide) {
    const rare = rareActions();
    acts = (
      <>
        {staleBlocked && recovery !== null && <IconButton icon="open" small name={recovery.label} context="" onClick={recovery.onClick} />}
        {offers.reject && asDrafted && !narrow && <RejectControl small context="" busy={busy} {...(rejectLabel !== undefined ? { name: rejectLabel } : {})} onReject={() => onReject()} />}
        {/* Critic F8: a chosen booking (a rule, a split, an item, a match) saves no rule, so no star offers to. */}
        {/* Critic N2: a payout line is approved as drafted (its parts' accounts aside) or ignored (D215 point 7); D221: */}
        {/* its star saves the source's payout rule (the drafted payout only, never a payout line drafted otherwise). */}
        {!card && starOffer && (
          <IconButton
            icon="rule"
            small
            className="pl-star"
            name={starName}
            context=""
            aria-disabled={busy ? true : undefined}
            onClick={starPress}
          />
        )}
        {offers.approve && (
          <IconButton
            icon="approve"
            small
            // Below stands what departs: the bubble never covers it.
            placement={departuresOf(action).length > 0 ? 'top' : 'bottom'}
            {...departsId(action)}
            className={['bz-commit pl-approve', open ? 'pl-commit' : '', staleBlocked ? 'pl-approve--disabled' : ''].filter(Boolean).join(' ')}
            name={commitName}
            context={staleBlocked ? t(staleKeys(action).reason) : open && blocked ? blockedWhy : open && payoutWhy !== null ? payoutWhy : ''}
            aria-disabled={commitInert ? true : undefined}
            onClick={() => {
              if (!commitInert) approveRow();
            }}
          />
        )}
        <BzMoreMenu label={t('lines.act.more', { party: facts.subject })} open={open} mode={rareMode} actions={rare} disabled={busy} always={pilot} />
      </>
    );
  } else if (staleBlocked && recovery !== null) {
    acts = <IconButton icon="open" small name={recovery.label} context="" onClick={recovery.onClick} />;
  } else if (isDraftingActor) {
    acts = <span className="pl-hint-word">{t('agent.card.selfHint')}</span>;
  } else {
    acts = (
      <Link className="pl-hint-word" to="/members">
        {t('agent.card.needs')}
      </Link>
    );
  }

  function rareActions(): BzRareAction[] {
    const out: BzRareAction[] = [];
    // D261 fix 3: on the Übersicht card the star is the first entry of Mehr (the mockup's "Freigeben und als Regel").
    if (card && starOffer && canDecide) out.push({ key: 'star', label: starName, onSelect: starPress, disabled: busy });
    if (narrow && offers.reject && asDrafted) out.push({ key: 'reject', label: rejectLabel ?? t('lines.act.reject'), onSelect: () => onReject(), disabled: busy });
    if (onAttach !== undefined) out.push({ key: 'attach', label: hint ? t('lines.act.attachMissing') : t('lines.act.attach'), warn: hint, onSelect: () => fileRef.current?.click(), disabled: busy });
    if (booking && inboxLine !== undefined && bankLedger !== null) {
      out.push({
        key: 'link',
        label: mode === 'entry' ? t('lines.act.unlink') : t('lines.act.link'),
        on: mode === 'entry' || linking,
        disabled: busy,
        onSelect: () => {
          if (!open) onOpenChange(true);
          if (mode === 'entry') {
            // Critic F2: back to what the line showed before the match: its split when it holds one.
            setMode(pos.length > 1 ? 'legs' : 'draft');
            setEntry(null);
            setLinking(false);
          } else setLinking((x) => !x);
          edit();
        },
      });
    }
    if (booking) out.push({ key: 'ignore', label: t('lines.act.ignore'), onSelect: ignoreNow, disabled: busy });
    if (keyboard !== null) {
      out.push({
        key: 'agent',
        label: t('lines.act.agent'),
        onSelect: () =>
          keyboard.openPalette(
            t('bankInbox.agent.question', { date: facts.date ?? '', party: facts.subject, amount: facts.amountMinor === null ? '' : formatMoney(facts.amountMinor, currency) }),
          ),
      });
    }
    return out;
  }

  // D216 Z7: a changed draft says so once, its own glyph before the date (or the word after the account); a refusal
  // keeps its state line.
  const stateLine = status?.tone === 'error' ? <Status kind="warn" label={status.text} className="pl-state" /> : null;
  const ruleGone = draftRuleId !== null && ctx !== null && bankTxnId !== null && ctx.lines.has(bankTxnId) && !ctx.rules.has(draftRuleId);
  const staleWords = (stale || ruleGone) && status === null ? (stale && action.staleReason !== undefined ? t(staleKeys(action).reason) : staleText !== undefined ? `${staleText}. ${t('lines.stale')}` : t('lines.stale')) : null;

  // --- the open line ------------------------------------------------------------------------------------
  // A changed draft is the person's to book, as on Bank: its fields stay open.
  const decide = canDecide && !busy;
  const textField =
    booking && openLine !== null && openLine.text !== null ? (
      <Tooltip content={t('lines.text')}>
        <input
          className="bz-field"
          type="text"
          value={text}
          maxLength={200}
          // D261 fix 2 (a): as wide as its words, so the open row's rule gives way before the text is cut.
          size={Math.max(16, text.length + 2)}
          aria-label={t('attention.line.text')}
          disabled={!decide || mode === 'entry' || mode === 'item'}
          onChange={(e) => {
            setText(e.target.value);
            edit();
          }}
          onBlur={() => {
            if (text.trim() === '' && openLine.text !== null) setText(openLine.text);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && decide && !blocked && payoutWhy === null) {
              e.preventDefault();
              commit(false);
            }
          }}
        />
      </Tooltip>
    ) : undefined;

  const payoutRuleId = ctx === null || bankTxnId === null ? null : str(ctx.lines.get(bankTxnId)?.payoutRuleId);
  const payoutRule = payoutDraft && payoutRuleId !== null ? ctx?.rules.get(payoutRuleId) : undefined;
  // UI pilot (item 4): the proposal without a rule shows where it comes from, first in the rule list.
  const pilotSource: { kind: 'payout' | 'agent' | 'item'; label: string; hint?: string } | null =
    !pilot || sourceRule !== null || stale
      ? null
      : payoutDraft
        ? { kind: 'payout', label: payoutRule !== undefined ? ruleDisplayName(t, ruleNamePref, shapeOf(payoutRule), accountOf, taxKind) : payoutName, hint: t('lines.source.payout') }
        : itemDoc !== null
          ? { kind: 'item', label: itemName ?? facts.kind, hint: t('lines.source.item') }
          : shownSource === 'agent'
            ? { kind: 'agent', label: t('lines.source.agentName'), hint: agentText ?? t('lines.source.agent') }
            : null;
  const ruleValueOwn =
    mode === 'rule' && ruleId !== null ? `rule:${ruleId}` : ruleNew ? RULE_NEW : sourceRule !== null && !noRule && mode === 'draft' && !legChanged ? `rule:${sourceRule.id}` : RULE_NONE;
  const ruleValue = pilotSource !== null && ruleValueOwn === RULE_NONE && !noRule && mode === 'draft' && !legChanged ? RULE_SOURCE : ruleValueOwn;
  // Critic F3: the rule a new rule from this line supersedes, named as the dropdown names rules: the line's own
  // rule (adapted on save), else the one standing in the slot.
  const replacedName = openLine?.rule != null ? ruleDisplayName(t, ruleNamePref, shapeOf(openLine.rule), accountOf, taxKind) : (openLine?.replaces ?? null);
  const newRuleOffered = !starMode && openLine?.starOffered === true && mode === 'draft' && pos.length <= 1;
  // 20.12.2026: the rule the line was made by is named even when it is not among the line's own rules (a payout
  // rule, a rule keyed otherwise): never "Keine Regel" while a rule applied.
  const appliedRuleId = ruleValue.startsWith('rule:') && ruleValue !== RULE_NONE && ruleValue !== RULE_NEW && ruleValue !== RULE_SOURCE ? ruleValue.slice(5) : (payoutRule !== undefined && ruleValue === RULE_NONE && !noRule && !pilot ? payoutRuleId : null);
  const appliedRuleOf = appliedRuleId === null ? undefined : ctx?.rules.get(appliedRuleId);
  const appliedOption = appliedRuleOf === undefined || appliedRuleId === null ? null : { id: appliedRuleId, name: ruleDisplayName(t, ruleNamePref, shapeOf(appliedRuleOf), accountOf, taxKind), match: ruleHintWords(t, ruleNamePref, shapeOf(appliedRuleOf), accountOf, taxKind) };
  const ruleField = booking ? (
    <BzRuleSelect
      party={facts.subject}
      rules={ruleOptions.map((r) => ({ id: r.id, name: r.name, match: r.match }))}
      applied={appliedOption}
      value={appliedRuleId !== null && ruleValue === RULE_NONE ? `rule:${appliedRuleId}` : ruleValue}
      // Review item 5: always in the list under `dropdown`, disabled with its reason where this line cannot be one.
      newRule={
        starMode
          ? null
          : newRuleOffered
            ? { offered: true, hint: replacedName !== null ? t('lines.rule.newReplaces', { name: replacedName }) : t('lines.rule.newHint') }
            : { offered: true, disabled: true, hint: pos.length > 1 || mode !== 'draft' ? t('lines.rule.newSplit') : t('lines.rule.newNeedsAccount') }
      }
      disabled={!decide || payout}
      source={pilotSource}
      onPick={(v) => {
        edit();
        if (v === RULE_SOURCE) {
          // Back to the proposal as it came: approved as drafted.
          setRuleNew(false);
          setNoRule(false);
          setItemId(null);
          setEntry(null);
          setLinking(false);
          setMode('draft');
          setPos(initialPos());
          setRuleId(null);
          return;
        }
        if (v === RULE_NEW) {
          setRuleNew(true);
          setNoRule(false);
          return;
        }
        setRuleNew(false);
        if (v === RULE_NONE) {
          // Keine Regel books the legs as they stand: nothing else changes.
          setNoRule(true);
          // Critic F2: a split under way stays the split; only a single position is the draft.
          if (mode === 'rule') setMode(pos.length > 1 ? 'legs' : 'draft');
          return;
        }
        const id = v.slice('rule:'.length);
        setNoRule(false);
        setItemId(null);
        setEntry(null);
        setLinking(false);
        if (id === draftRuleId || (sourceRule !== null && id === sourceRule.id && draftRuleId === null)) {
          // Back to the draft's own booking: approved as drafted.
          setMode('draft');
          setPos(initialPos());
          setRuleId(null);
          return;
        }
        setMode('rule');
        setRuleId(id);
      }}
    />
  ) : undefined;

  const items = incoming ? (ctx?.invoices ?? []).filter((i) => i.currency === currency).map((i) => ({ id: i.documentId, label: `${i.number ?? ''} ${i.contactName ?? ''}`.trim(), open: i.openMinor })) : (ctx?.bills ?? []).filter((b) => b.currency === currency).map((b) => ({ id: b.vendorBillId, label: `${b.reference ?? ''} ${b.vendorName ?? ''}`.trim(), open: b.openMinor }));
  const accountField = (i: number, full = true): ReactNode => {
    const p = pos[i];
    if (p === undefined) return null;
    const a = chartAccount(chart, p.accountId);
    const itemGroup: SelectGroup[] =
      !payout && i === 0 && pos.length === 1 && items.length > 0
        ? [{ label: t(incoming ? 'lines.pick.items' : 'lines.pick.bills'), options: items.map((it) => ({ value: `item:${it.id}`, label: `${it.label} ${formatMoney(it.open, currency)}` })) }]
        : [];
    const item = mode === 'item' ? items.find((it) => it.id === itemId) : undefined;
    return (
      <BzFieldTip content={t('attention.line.account')}>
        {(onOpenChange) => (
        <span className="bz-k">
          <Select
            onOpenChange={onOpenChange}
            ariaLabel={i === 0 ? t('attention.line.account') : t('bankInbox.split.accountOf', { n: i + 1 })}
            value={mode === 'item' && item !== undefined ? `item:${item.id}` : (a?.id ?? p.accountId ?? '')}
            groups={[...itemGroup, ...accountGroups(t, chart, incoming, p.accountId)]}
            placeholder={t('lines.chooseAccount')}
            displayLabel={mode === 'item' && item !== undefined ? item.label : a !== undefined ? (full ? `${a.number} ${a.name}` : a.number) : undefined}
            popMinWidth={300}
            disabled={!decide}
            onChange={(v) => {
              edit();
              if (v.startsWith('item:')) {
                setMode('item');
                setItemId(v.slice('item:'.length));
                setRuleNew(false);
                return;
              }
              if (mode === 'item' || mode === 'rule' || mode === 'entry') setMode(pos.length > 1 ? 'legs' : 'draft');
              setItemId(null);
              setEntry(null);
              const next = chart.find((x) => x.id === v);
              setPos((cur) => cur.map((x, j) => (j === i ? { ...x, accountId: v, taxCode: next !== undefined && next.vatCodeDefault !== null ? next.vatCodeDefault : x.taxCode } : x)));
            }}
          />
        </span>
        )}
      </BzFieldTip>
    );
  };
  const taxOptions = taxCodes.map((c) => ({ value: c.code, label: taxCodeFieldName(t, c) }));
  // UI pilot unit 2: a payout part's (or a whole step's) account and MWST code. The amounts are the plan's; the choice
  // is held per leg index and sent as the drafted target's overrides. No account default code is applied: the stated
  // VAT stands unless the person picks another code.
  const setPayoutEdit = (indexes: readonly number[], patch: PartEdit) => {
    edit();
    setPayoutEdits((cur) => {
      const next = new Map(cur);
      for (const i of indexes) next.set(i, { ...(next.get(i) ?? {}), ...patch });
      return next;
    });
  };
  const payoutAccountSelect = (indexes: readonly number[], part: BookingPart, full: boolean, label: string, common?: string | null): ReactNode => {
    const side = part.edit ?? 'credit';
    const current = common !== undefined ? common : side === 'credit' ? part.creditId : part.debitId;
    const a = chartAccount(chart, current);
    return (
      <BzFieldTip content={t('attention.line.account')}>
        {(onOpenChange) => (
          <span className="bz-k">
            <Select
              onOpenChange={onOpenChange}
              ariaLabel={label}
              value={a?.id ?? current ?? ''}
              groups={accountGroups(t, chart, side === 'credit', current)}
              placeholder={t('lines.chooseAccount')}
              displayLabel={a !== undefined ? (full ? `${a.number} ${a.name}` : a.number) : undefined}
              popMinWidth={300}
              disabled={!decide}
              onChange={(v) => setPayoutEdit(indexes, { accountId: v })}
            />
          </span>
        )}
      </BzFieldTip>
    );
  };
  /**
   * The coordinator's narrowing (22.11.2026): a payout part's MWST is FIXED by the processor's statement, so it is read
   * (its words, the reason on hover), never a field; `code` undefined: the parts of a step differ.
   */
  const payoutVatRead = (code: string | null | undefined): ReactNode => {
    const words = code === undefined ? t('lines.steps.mixedVat') : code === null || code === '' ? t('taxCode.none') : (() => {
      const c = taxCodes.find((x) => x.code === code);
      return c === undefined ? code : taxCodeFieldName(t, c);
    })();
    return (
      <Tooltip content={t('lines.steps.vatFixed')}>
        <span className="bzb-vatcode" tabIndex={0} data-vat-fixed="true" aria-label={`${words}. ${t('lines.steps.vatFixed')}`}>
          {words}
        </span>
      </Tooltip>
    );
  };
  const vatField = (i: number, vatAccount: string | null = null): ReactNode => {
    const p = pos[i];
    if (p === undefined || mode === 'item' || mode === 'entry' || mode === 'rule') return null;
    // D216 Z2: no MWST row before an account is chosen ("each fact once": the line waits for its account first).
    if (chartAccount(chart, p.accountId) === undefined) return null;
    const opts = p.taxCode !== null && !taxCodes.some((c) => c.code === p.taxCode) ? [{ value: p.taxCode, label: p.taxCode }, ...taxOptions] : taxOptions;
    const chosen = taxCodes.find((c) => c.code === p.taxCode);
    // The MWST row names the VAT account the engine books and the rate ("1170 Vorsteuer 8.1 %").
    const shown = chosen === undefined ? undefined : `${vatAccount !== null ? `${vatAccount} ` : ''}${taxCodeFieldName(t, chosen)}`;
    return (
      <BzFieldTip content={t('attention.line.vat')}>
        {(onOpenChange) => (
          <span className="bz-k">
            <Select
              ariaLabel={i === 0 ? t('attention.line.vat') : t('bankInbox.split.vatOf', { n: i + 1 })}
              value={p.taxCode ?? ''}
              options={[{ value: '', label: t('taxCode.none') }]}
              groups={[{ label: t('attention.line.vatCodes'), options: opts }]}
              popMinWidth={260}
              disabled={!decide}
              onOpenChange={onOpenChange}
              {...(shown !== undefined ? { displayLabel: shown } : {})}
              onChange={(v) => {
                edit();
                setPos((cur) => cur.map((x, j) => (j === i ? { ...x, taxCode: v === '' ? null : v } : x)));
              }}
            />
          </span>
        )}
      </BzFieldTip>
    );
  };
  const plain = (id: string | null): BzSide => {
    if (id === null) return { kind: 'none' };
    const a = chartAccount(chart, id);
    return { kind: 'plain', number: a?.number ?? '', name: a?.name ?? id };
  };
  const bankSide: BzSide = bankLedger !== null ? plain(bankLedger) : { kind: 'plain', number: '', name: t('lines.legs.bank') };

  let legsNode: ReactNode = null;
  if (booking) {
    // Critic F4 (D215 point 7): a payout's legs are read-only until D212 phase B brings its own; it is approved
    // as drafted or ignored, never re-booked here.
    const editable = !payout && ((mode === 'draft' && leg !== null) || mode === 'legs' || mode === 'item');
    let rows: BzLeg[] = [];
    let note: ReactNode = null;
    if (mode === 'entry' && entry !== null) {
      note = t('lines.legs.matched', { date: entry.date });
    } else if (mode === 'rule' && rule?.outcome === 'ignore') {
      note = t('lines.legs.ignored');
    } else if (editable && mode !== 'item') {
      // D216 Z2: a single position's MWST is its own row under it, with the VAT the engine derives (that derived leg
      // is not drawn a second time).
      const single = pos.length === 1 && composed !== null ? legPairsOf(composed, bankLedger, null, vatIds).find((x) => x.derived) : undefined;
      const singleVat = single === undefined ? null : incoming ? single.creditId : single.debitId;
      rows = pos.map((p, i) => {
        const counter: BzSide = { kind: 'field', node: accountField(i) };
        const figureMinor =
          i === 0
            ? mode === 'legs'
              ? (splitLegs?.rest ?? gross)
              : composed !== null && p.accountId !== null
                ? (netOn(composed, chartAccount(chart, p.accountId)?.id ?? p.accountId) ?? gross)
                : gross
            : 0;
        return {
          key: String(p.key),
          debit: incoming ? bankSide : counter,
          credit: incoming ? counter : bankSide,
          vat: vatField(i, i === 0 && singleVat !== null ? (chartAccount(chart, singleVat)?.number ?? null) : null),
          ...(i === 0 && single !== undefined ? { vatAmount: <span className="t-num">{bzFigure(single.minor, currency)}</span> } : {}),
          amount:
            i === 0 ? (
              <span className="t-num">{bzFigure(figureMinor, currency)}</span>
            ) : (
              <input
                className="bz-field t-num"
                inputMode="decimal"
                aria-label={t('bankInbox.split.amountOf', { n: i + 1, party: facts.subject })}
                value={p.amount}
                disabled={!decide}
                onChange={(e) => {
                  edit();
                  const value = e.target.value;
                  setPos((cur) => cur.map((x, j) => (j === i ? { ...x, amount: value } : x)));
                }}
              />
            ),
          remove:
            i > 0 ? (
              <IconButton
                icon="remove"
                small
                context={t('bankInbox.split.position', { n: i + 1 })}
                disabled={!decide}
                onClick={() => {
                  edit();
                  setPos((cur) => {
                    const next = cur.filter((_, j) => j !== i);
                    if (next.length <= 1) setMode('draft');
                    return next;
                  });
                }}
              />
            ) : undefined,
        };
      });
      // The VAT legs the engine derives, plain (a split is composed once every position is complete).
      if (composed !== null) {
        // Every composed pair on an account the person does not book (its VAT legs), even without captions.
        const own = pos.flatMap((p) => (p.accountId === null ? [] : [p.accountId, chartAccount(chart, p.accountId)?.id ?? p.accountId]));
        for (const pair of legPairsOf(composed, bankLedger, null, vatIds)) {
          if (!pair.derived && (pair.otherId === null || own.includes(pair.otherId))) continue;
          if (single !== undefined && pair.key === single.key && pos[0] !== undefined && vatField(0) !== null) continue;
          rows.push({ key: `vat-${pair.key}`, debit: plain(pair.debitId), credit: plain(pair.creditId), amount: <span className="t-num">{bzFigure(pair.minor, currency)}</span>, derived: true });
        }
      }
    } else if (composed !== null) {
      const via = str(draftTarget.viaAccountId) ?? (mode === 'rule' ? (rule?.viaAccountId ?? null) : draftRuleId !== null ? (ctx?.rules.get(draftRuleId)?.viaAccountId ?? null) : null);
      rows = legPairsOf(composed, bankLedger, via, vatIds).map((pair) => {
        // An open item: the open item's side is the account list (a field), so the person can choose again.
        const itemSide = mode === 'item' && !pair.derived && pair.otherId !== null;
        const side = (id: string | null): BzSide => (itemSide && id === pair.otherId ? { kind: 'field', node: accountField(0) } : plain(id));
        return { key: pair.key, debit: side(pair.debitId), credit: side(pair.creditId), amount: <span className="t-num">{bzFigure(pair.minor, currency)}</span>, derived: pair.derived };
      });
    }
    if (payout && note === null) note = t('lines.legs.preset');
    const loading = rows.length === 0 && note === null ? (compose.status === 'failed' ? null : t('lines.legs.loading')) : null;
    legsNode = (
      <BzLegs
        legs={rows}
        withVat={editable && mode !== 'item'}
        // D216 Z4: the counter side is the wide one on every booking (a phone drops the bank side once).
        wide={incoming ? 'credit' : 'debit'}
        note={note ?? loading}
        onAdd={
          decide && !payout && (mode === 'draft' || mode === 'legs') && leg !== null
            ? () => {
                edit();
                setMode('legs');
                setRuleNew(false);
                setPos((cur) => [...(cur.length === 0 ? initialPos() : cur), { key: newKey(), accountId: null, taxCode: null, amount: '' }]);
              }
            : null
        }
      />
    );
  } else if (openLine !== null && openLine.readback !== undefined && openLine.readback !== null) {
    legsNode = <p className="bz-fact">{openLine.readback}</p>;
  }

  // --- UI pilot: the booking read as steps (BzBooking) ----------------------------------------------------------
  let bookingNode: ReactNode = null;
  if (pilot && booking) {
    const accountWords = (id: string) => {
      const a = chartAccount(chart, id);
      return a === undefined ? undefined : { number: a.number, name: a.name };
    };
    const taxWords = (code: string | null) => {
      if (code === null || code === '') return t('taxCode.none');
      const c = taxCodes.find((x) => x.code === code);
      return c === undefined ? code : taxCodeFieldName(t, c);
    };
    const idOf = (id: string | null) => (id === null ? null : (chartAccount(chart, id)?.id ?? id));
    const bankId = bankLedger;
    // The VAT each taxed leg composes to, read off the engine's captions in the order of its taxed lines.
    const captions: { tax: number; vatAccount: string | null }[] = compose.status === 'answered' ? compose.answer.captions.flatMap((c) => (c !== null && c.ok ? [{ tax: c.tax, vatAccount: c.vatAccount }] : [])) : [];
    const vatSide = (side: 'debit' | 'credit'): string | null => {
      if (composed === null) return null;
      const ids = new Set(composed.filter((l) => vatIds.has(l.accountId) && (side === 'debit' ? l.debit > 0 : l.credit > 0)).map((l) => l.accountId));
      return ids.size === 1 ? ([...ids][0] ?? null) : null;
    };
    // D261 fix 2 (c): a VAT account (the engine's, or the chart's 1170/1171/2200/2201) and the code its line names.
    const isVatLedger = (id: string) => vatIds.has(id) || VAT_ACCOUNT_NUMBERS.includes(chartAccount(chart, id)?.number ?? '');
    const vatCodeFor = (vatAccountId: string, vatMinor: number, netMinor: number) => inputTaxCodeFor(taxCodes, chartAccount(chart, vatAccountId)?.number ?? null, vatMinor, netMinor);
    const editable = !payout && ((mode === 'draft' && leg !== null) || mode === 'legs');
    const settlementTarget = rec(draftTarget.settlement);
    let payoutParts = false;
    let steps: BookingStep[] = [];
    let viaId: string | null = null;
    let note: ReactNode = null;
    if (mode === 'entry' && entry !== null) note = t('lines.legs.matched', { date: entry.date });
    else if (mode === 'rule' && rule?.outcome === 'ignore') note = t('lines.legs.ignored');
    else if (Object.keys(settlementTarget).length > 0 && mode === 'draft' && Array.isArray(draftTarget.legs)) {
      // A payout booked with all its parts: its steps through its clearing account (read only until unit 2).
      viaId = payoutMatch?.clearingAccountId ?? null;
      const legs = (draftTarget.legs as unknown[]).flatMap((l) => {
        const x = rec(l);
        const accountId = str(x.accountId);
        return accountId === null || typeof x.amountMinor !== 'number' ? [] : [{ accountId, amountMinor: x.amountMinor, taxCode: str(x.taxCode), taxAmountMinor: typeof x.taxAmountMinor === 'number' ? x.taxAmountMinor : null, eventId: str(x.eventId) }];
      });
      // UI pilot unit 2: its members' parts carry an account field (the person's choice shown, the engine's refusal at
      // the part); their MWST is the plan's and read. `lines.part_fields = read` keeps the parts read (BzBooking).
      // D221 (critic r1 CR-2): each part shows the account it books on: the drafted move (a payout rule's) unless the
      // person changed it.
      const effective = new Map<number, PartEdit>(payoutOverrides.map((o) => [o.leg, { accountId: o.accountId }]));
      for (const [i, e] of payoutEdits) effective.set(i, { ...(effective.get(i) ?? {}), ...e });
      const shown = new Map(
        [...effective.entries()].map(([i, e]) => [i, payoutRefusal !== null && payoutRefusal.leg === i && payoutWhy !== null ? { ...e, warn: payoutWhy } : e] as const),
      );
      payoutParts = decide && mode === 'draft' && viaId !== null;
      steps = withPartEdits(throughSteps({ legs, bankId, viaId, lineMinor, events: payoutMatch?.events ?? null, vatAccountFor: vatSide, firstKind: 'payout', partNames: partNamesPref === 'kind' ? 'kind' : 'text' }), viaId, shown, payoutParts);
    } else if (mode === 'draft' && leg === null && draftTarget.kind === 'accounts' && Array.isArray(draftTarget.legs) && draftTarget.legs.length > 1 && (str(draftTarget.viaAccountId) ?? '') === '') {
      // D261 fix 2: an agent's booking of several legs against the bank, read off the draft: each part with its own
      // words and its own VAT (its code, the VAT under its amount); a Sammelauftrag's creditor payments each a step.
      const legs: DraftedLeg[] = (draftTarget.legs as unknown[]).flatMap((l) => {
        const x = rec(l);
        const accountId = str(x.accountId) ?? str(x.account);
        return accountId === null || typeof x.amountMinor !== 'number' ? [] : [{ accountId: idOf(accountId) ?? accountId, amountMinor: x.amountMinor, taxCode: str(x.taxCode), description: str(x.description) }];
      });
      const caps = compose.status === 'answered' ? compose.answer.captions.map((c) => (c !== null && c.ok ? { tax: c.tax, vatAccount: c.vatAccount } : null)) : null;
      steps = draftedSteps({ legs, bankId, lineMinor, captions: captionsPerLeg(legs, caps), isVatAccount: isVatLedger, codeFor: vatCodeFor });
    } else if (editable) {
      const taxed = pos.flatMap((p, i) => (p.taxCode !== null && p.taxCode !== '' ? [i] : []));
      const parts: BookingPart[] = pos.map((p, i) => {
        const cap = captions.length === taxed.length && taxed.includes(i) ? captions[taxed.indexOf(i)] : undefined;
        const acc = idOf(p.accountId);
        return {
          key: String(p.key),
          debitId: incoming ? bankId : acc,
          creditId: incoming ? acc : bankId,
          grossMinor: i === 0 ? (mode === 'legs' ? (splitLegs?.rest ?? gross) : gross) : (parseMoneyInput(p.amount) ?? 0),
          vatMinor: cap !== undefined && cap.tax !== 0 ? cap.tax : null,
          vatAccountId: cap?.vatAccount ?? null,
          taxCode: p.taxCode,
          note: null,
          edit: incoming ? 'credit' : 'debit',
          index: i,
        };
      });
      steps = [{ key: 'booking', kind: 'booking', parts }];
    } else if (composed !== null) {
      viaId = str(draftTarget.viaAccountId) ?? (mode === 'rule' ? (rule?.viaAccountId ?? null) : draftRuleId !== null ? (ctx?.rules.get(draftRuleId)?.viaAccountId ?? null) : null);
      const parts: BookingPart[] = [];
      for (const pair of legPairsOf(composed, bankLedger, viaId, vatIds)) {
        const last = parts[parts.length - 1];
        // A VAT leg follows the leg it is the tax of (the engine composes net, then its VAT): its share of that part.
        if (pair.derived && last !== undefined && last.key !== `bank-${viaId ?? ''}`) {
          // D261 fix 2 (c): the part carries the code its VAT names (never "Ohne MWST" beside a VAT figure).
          if (last.taxCode === null && pair.otherId !== null) last.taxCode = vatCodeFor(pair.otherId, pair.minor, last.grossMinor - (last.vatMinor ?? 0));
          last.vatMinor = (last.vatMinor ?? 0) + pair.minor;
          last.vatAccountId = pair.otherId;
          last.grossMinor += pair.minor;
          continue;
        }
        // An open item: its side is the account list, so the person can choose again.
        const itemSide = mode === 'item' && !pair.derived && pair.otherId !== null ? (pair.debitId === pair.otherId ? 'debit' : 'credit') : null;
        parts.push({ key: pair.key, debitId: pair.debitId, creditId: pair.creditId, grossMinor: pair.minor, vatMinor: null, vatAccountId: null, taxCode: null, note: null, edit: itemSide, index: itemSide === null ? null : 0 });
      }
      // D261 fix 2 (c): a VAT line the engine did not caption (a plain 1170/1171 leg) folds into its expense part too.
      const own = (p: BookingPart) => (p.debitId === bankId || p.debitId === viaId ? p.creditId : p.debitId);
      parts.splice(0, parts.length, ...foldVatParts(parts, own, isVatLedger, vatCodeFor));
      const head = viaId !== null ? parts.findIndex((p) => p.key === `bank-${viaId ?? ''}`) : -1;
      steps =
        head === -1
          ? [{ key: 'booking', kind: 'booking', parts }]
          : [
              { key: 'step-0', kind: 'booking', parts: [parts[head] as BookingPart] },
              { key: 'step-1', kind: 'booking', parts: parts.filter((_, i) => i !== head) },
            ];
    }
    if (payout && note === null && steps.length === 0) note = t('lines.legs.preset');
    if (steps.length === 0 && note === null && compose.status !== 'failed') note = t('lines.legs.loading');
    const canSplit = decide && !payout && (mode === 'draft' || mode === 'legs') && leg !== null;
    bookingNode = (
      <BzBooking
        steps={steps}
        currency={currency}
        lineMinor={lineMinor}
        bankId={bankId}
        viaId={viaId}
        view={bookingView}
        accountOf={accountWords}
        taxWords={taxWords}
        fieldFor={(part, full) => (part.index === null ? null : payoutParts ? payoutAccountSelect([part.index], part, full, t('lines.steps.partAccount', { n: part.index + 1 })) : accountField(part.index, full))}
        vatFieldFor={(part) => (part.index === null ? null : payoutParts ? payoutVatRead(part.taxCode) : !editable ? null : vatField(part.index))}
        {...(payoutParts
          ? {
              stepFieldFor: (step: BookingStep, full: boolean) => {
                const at = step.parts.flatMap((p) => (p.index === null ? [] : [p.index]));
                const first = step.parts[0];
                return at.length === 0 || first === undefined ? null : payoutAccountSelect(at, first, full, t('lines.steps.stepAccount', { step: t(`lines.steps.kind.${step.kind}`) }), stepSide(step, stepEditSide(step) ?? 'credit'));
              },
              stepVatFieldFor: (step: BookingStep) => payoutVatRead(stepTaxCode(step)),
            }
          : {})}
        amountFor={(part) => {
          const i = part.index;
          const p = i === null ? undefined : pos[i];
          if (i === null || i === 0 || p === undefined || mode !== 'legs') return null;
          return (
            <input
              className="bz-field t-num"
              inputMode="decimal"
              aria-label={t('bankInbox.split.amountOf', { n: i + 1, party: facts.subject })}
              value={p.amount}
              disabled={!decide}
              onChange={(e) => {
                edit();
                const value = e.target.value;
                setPos((cur) => cur.map((x, j) => (j === i ? { ...x, amount: value } : x)));
              }}
            />
          );
        }}
        removeFor={(part) => {
          const i = part.index;
          if (i === null || i === 0 || mode !== 'legs') return null;
          return (
            <IconButton
              icon="remove"
              small
              context={t('bankInbox.split.position', { n: i + 1 })}
              disabled={!decide}
              onClick={() => {
                edit();
                setPos((cur) => {
                  const next = cur.filter((_, j) => j !== i);
                  if (next.length <= 1) setMode('draft');
                  return next;
                });
              }}
            />
          );
        }}
        tools={
          canSplit ? (
            <IconButton
              icon="split"
              small
              name={t('lines.legs.add')}
              context={t('lines.legs.addContext')}
              onClick={() => {
                edit();
                setMode('legs');
                setRuleNew(false);
                setPos((cur) => [...(cur.length === 0 ? initialPos() : cur), { key: newKey(), accountId: null, taxCode: null, amount: '' }]);
              }}
            />
          ) : null
        }
        note={note}
        // Side-by-side round 1 (item 9): the single booking's step name, the bank's word for the transaction.
        singleLabel={inboxFacts?.bankCode?.label != null ? (locale === 'en' ? inboxFacts.bankCode.label.en : inboxFacts.bankCode.label['de-CH']) : t('lines.steps.kind.booking')}
      />
    );
  }

  const factsNode = (() => {
    if (!booking) return null;
    const lf = inboxLine === undefined ? null : lineFactsOf(inboxLine);
    const bankText = lf?.bankText ?? lf?.additionalInfo ?? inboxLine?.remittance.text ?? null;
    const instructed = lf?.instructed ?? null;
    const foreign = instructed !== null && instructed.currency !== currency ? instructed : null;
    const rate = lf?.exchange?.rate ?? null;
    const reference =
      inboxLine === undefined
        ? null
        : inboxLine.remittance.referenceValue !== null && inboxLine.remittance.referenceKind !== '' && inboxLine.remittance.referenceKind !== 'NON'
          ? inboxLine.remittance.referenceValue
          : (lf?.refs.accountServicerRef ?? inboxLine.entryRef ?? null);
    const belege = action.belege ?? [];
    const own = belege[0];
    // UI pilot: the bank's text as the bank sent it, unless the row already says it so; the reference once. D261
    // (judge r2): a bank text the readable words left as it was is the row's message again, so it is not repeated.
    const sameWords = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
    const pilotText = bankText !== null && !(bankTextPref === 'raw' && alreadySays(rowText, bankText)) && !sameWords(rowText, bankText) ? bankText : null;
    return (
      <BzFacts
        {...(pilot ? { rawText: true, iban: inboxLine?.counterparty.iban ?? null } : {})}
        // Say each fact once: the bank's text only when neither the row nor the field already holds it.
        bankText={pilot ? pilotText : bankText !== null && !alreadySays(`${rowText} ${text}`, bankText) ? bankText : null}
        valuta={inboxLine?.valueDate != null ? formatDate(inboxLine.valueDate) : null}
        fx={foreign === null ? null : rate !== null ? t('lines.facts.fx', { amount: formatMoney(foreign.amountMinor, foreign.currency), rate }) : formatMoney(foreign.amountMinor, foreign.currency)}
        reference={pilot && reference !== null && bankText !== null && alreadySays(bankText, reference) ? null : reference}
        // D216 Z4: on a phone the legs drop the bank side; the facts say it once.
        against={bankSide.kind === 'plain' ? `${bankSide.number} ${bankSide.name}`.trim() : null}
        beleg={own === undefined ? null : { name: own.filename ?? t('belegPreview.unnamed'), onOpen: () => void beleg.open(own) }}
        extra={
          payout && isRevenueNumber(chartAccount(chart, first?.accountId ?? null)?.number) ? (
            <Tooltip content={t('attention.line.payoutWarn')}>
              <span className="bz-fact pl-warn" role="img" aria-label={t('attention.line.payoutWarn')}>
                <StatusWarnGlyph size={16} />
              </span>
            </Tooltip>
          ) : null
        }
      />
    );
  })();

  const noteField =
    ruleNew && ruleNotePref !== 'off' && booking && mode === 'draft' ? (
      // D216 W6: the comment to the agent, beside the new rule it rides; Buchen saves both.
      <div className="bz-rulenote" role="group" aria-label={t('lines.rule.new')}>
        <input
          type="text"
          className="bz-field"
          aria-label={t('attention.line.comment')}
          placeholder={t('attention.line.comment')}
          value={note ?? openLine?.ruleNote ?? ''}
          maxLength={500}
          disabled={!decide}
          onChange={(e) => {
            edit();
            setNote(e.target.value);
          }}
        />
      </div>
    ) : null;
  const below =
    linking && mode !== 'entry' && inboxLine !== undefined && bankLedger !== null && workspaceId !== null ? (
      <EntryPick
        workspaceId={workspaceId}
        line={inboxLine}
        bankLedger={bankLedger}
        disabled={!decide}
        onPick={(id, date) => {
          edit();
          setMode('entry');
          setEntry({ id, date });
          setLinking(false);
          setRuleNew(false);
        }}
      />
    ) : null;

  // --- D261 fix 3: the Übersicht card's open row, ONE line (the mockup's `uebersicht-mock-open`) -------------------
  // Buchungstext, then the booking as the row reads it (the account, an, the bank; money in the other way round), the
  // MWST code and the amount with its MWST share. Several parts (a Sammelauftrag, a payout) are one button that opens
  // the booking in Pendenzen, where its steps are. The rule and the bank's text are on the row already: never again.
  const cardLine = (() => {
    if (!card || openLine === null) return null;
    if (!booking) {
      const words = openLine.readback ?? null;
      return (
        <div className="bz-oneline" data-card-line="read">
          {words !== null && words !== '' && <span className="bz-oneline__read">{words}</span>}
          {openLine.lineHref !== null && <IconButton icon="open" small context={t('attention.line.openLine')} onClick={() => navigate(openLine.lineHref as string)} />}
        </div>
      );
    }
    const partCount = drafted !== null && drafted.length > 1 ? drafted.length : null;
    const parts = partCount ?? (payoutDraft ? 1 : 0);
    const bankA = bankLedger === null ? undefined : chartAccount(chart, bankLedger);
    const bank = bankA === undefined ? null : (
      <Tooltip content={`${bankA.number} ${bankA.name}`}>
        <span className="bz-oneline__bank t-num" tabIndex={0}>
          {bankA.number}
        </span>
      </Tooltip>
    );
    const an = (
      <Tooltip content={t('lines.steps.an')}>
        <span className="bz-oneline__an" role="img" aria-label={t('lines.steps.an')}>
          <ArrowAnGlyph size={16} />
        </span>
      </Tooltip>
    );
    const one = parts === 0 && leg !== null && mode !== 'entry';
    // A rule's booking of the whole line to one account reads the same way, read only: the rule decides it, and Öffnen
    // (Pendenzen, where the Regel is) changes it. Display only: the card books exactly the drafted rule.
    const ruleLeg =
      parts === 0 && leg === null && mode === 'draft' && sourceRule !== null && sourceRule.outcome === 'legs' && sourceRule.legs.length === 1 && sourceRule.viaAccountId === null
        ? (sourceRule.legs[0] ?? null)
        : null;
    const code = one ? (first?.taxCode ?? null) : (ruleLeg?.taxCode ?? null);
    const rate = code === null ? 0 : (taxCodes.find((c) => c.code === code)?.rateBp ?? 0);
    const vatMinor = rate > 0 ? Math.round((gross * rate) / (10000 + rate)) : 0;
    return (
      <div className="bz-oneline" data-card-line={parts > 0 ? 'parts' : one ? 'booking' : ruleLeg !== null ? 'rule' : 'text'}>
        {textField !== undefined && <span className="bz-oneline__text">{textField}</span>}
        {one && (
          <span className="bz-oneline__books">
            {incoming ? (
              <>
                {bank}
                {an}
                {accountField(0, true)}
              </>
            ) : (
              <>
                {accountField(0, true)}
                {an}
                {bank}
              </>
            )}
          </span>
        )}
        {one && <span className="bz-oneline__vat">{vatField(0)}</span>}
        {ruleLeg !== null && (() => {
          const a = chartAccount(chart, ruleLeg.accountId);
          const named = sourceRule?.legNames[0];
          const acc = a !== undefined ? `${a.number} ${a.name}` : `${named?.accountNumber ?? ''} ${named?.accountName ?? ''}`.trim();
          const vat = taxCodes.find((c) => c.code === ruleLeg.taxCode);
          return (
            <>
              <span className="bz-oneline__books" data-card-line-rule="">
                {incoming ? (
                  <>
                    {bank}
                    {an}
                    <span className="bz-oneline__acc">{acc}</span>
                  </>
                ) : (
                  <>
                    <span className="bz-oneline__acc">{acc}</span>
                    {an}
                    {bank}
                  </>
                )}
              </span>
              <span className="bz-oneline__vat bz-oneline__vat--read">{vat !== undefined ? taxCodeFieldName(t, vat) : t('taxCode.none')}</span>
            </>
          );
        })()}
        {parts > 0 && (
          <IconButton
            icon="split"
            small
            className="bz-oneline__parts"
            name={partCount !== null ? t('attention.line.cardParts', { count: partCount }) : t('attention.line.cardPartsAll')}
            context={t('attention.line.cardPartsTip')}
            onClick={() => navigate('/attention', { state: { from: '/overview', openRow: action.actionId } })}
          />
        )}
        <span className="bz-oneline__amount">
          <span className="t-num">{formatMoney(lineMinor, currency, { signed: true })}</span>
          {vatMinor > 0 && (
            <Tooltip content={t('attention.line.vat')}>
              <span className="bz-oneline__vatshare t-num" tabIndex={0}>
                <PercentGlyph size={12} aria-hidden="true" />
                {formatMoney(vatMinor, currency)}
              </span>
            </Tooltip>
          )}
        </span>
      </div>
    );
  })();

  // D271: the receipt column (Bank's, the same line): the Vorschlag's Belege (filed now, or attached on confirming;
  // the payload's `attach` when the queue names no Belege), the line's fitting receipt, or a missing one (the hint).
  const receiptColumn = useBzReceipt();
  const vorschlagBelege = action.belege ?? [];
  const comingIds = vorschlagBelege.length > 0 ? vorschlagBelege.filter((b) => b.pending).map((b) => b.fileId) : attachIdsOf(action.payload);
  const receiptState = receiptStateOf({
    // A filed Beleg of the Vorschlag may already be linked to the line: never counted twice.
    attached: Math.max(inboxLine?.receiptCount ?? 0, vorschlagBelege.filter((b) => !b.pending).length),
    coming: comingIds.length,
    candidates: inboxLine?.belegCandidates?.length ?? 0,
    // The one rule (`receiptMissing`): a Vorschlag names this line, so it is «Bereit», never «Brauchen dich»; a booked
    // line keeps the engine's needsReceipt. The Vorsteuer hint (`missingBeleg`, `attention.row_hints`) still marks a
    // Vorschlag that claims Vorsteuer with no Beleg.
    missing:
      hint ||
      (inboxLine !== undefined && receiptMissing({ state: inboxLine.state, needsReceipt: inboxLine.needsReceipt === true, needsYou: false, amountMinor: inboxLine.amountMinor })),
  });
  const receiptNode = (
    <ReceiptMark
      state={receiptState}
      onAttach={onAttach !== undefined ? () => fileRef.current?.click() : null}
      {...(vorschlagBelege.length > 0 ? { peek: () => <VorschlagBelege actionId={action.actionId} belege={vorschlagBelege} canPreview={canDecide} /> } : {})}
    />
  );
  const hintNode =
    hint && !receiptColumn && (!open || rareMode === 'menu' || pilot) ? (
      <Tooltip content={t('attention.line.missingBeleg')}>
        <span className="pl-hint pl-hint--glyph bz-hint" role="img" aria-label={t('attention.line.missingBeleg')} data-hint="beleg">
          {/* UI pilot, side-by-side round 1 (item 5): the warn paperclip, the pick's mark for a missing Beleg. */}
          {pilot ? <AttachGlyph size={16} /> : <StatusWarnGlyph size={16} />}
        </span>
      </Tooltip>
    ) : undefined;

  return (
    <article className={['pl pl--full bz-sub', open ? 'pl--open' : '', current ? 'pl--current' : ''].filter(Boolean).join(' ')} data-action-id={action.actionId} data-changed={stale ? 'true' : undefined} data-open={open ? 'true' : undefined}>
      <BzLine
        id={action.actionId}
        open={open}
        onToggle={() => onOpenChange(!open)}
        date={bzListDate(facts.date, look.listDate)}
        stale={staleWords}
        party={facts.subject}
        {...(hintNode !== undefined ? { hint: hintNode } : {})}
        text={rowText}
        books={books}
        amountMinor={facts.amountMinor}
        currency={currency}
        plus={facts.direction === 'in'}
        {...(box !== undefined ? { box: box ?? <span aria-hidden="true" /> } : {})}
        acts={acts}
        receipt={receiptNode}
        textField={card ? undefined : textField}
        ruleField={card ? undefined : ruleField}
        facts={card ? undefined : 
          <>
            {factsNode}
            {/* UI pilot: the rare actions as icons under the facts (the details), Agent fragen among them. */}
            {pilot ? rareMode !== 'menu' && <BzRareIcons mode="icons" agentIcon actions={canDecide ? rareActions() : []} /> : look.rare === 'bottom_left' && <BzRareIcons mode={rareMode} actions={canDecide ? rareActions() : []} />}
          </>
        }
        rare={!pilot && look.rare === 'actions_column' ? <BzRareIcons mode="icons" actions={canDecide ? rareActions() : []} /> : null}
        legs={
          <>
            {detailSlot}
            {card ? cardLine : pilot && booking ? bookingNode : legsNode}
          </>
        }
        stable={pilot && !card}
        detailsPlace={detailsPlace}
        below={
          noteField !== null || below !== null ? (
            <>
              {noteField}
              {below}
            </>
          ) : null
        }
        state={
          stateLine !== null || departuresOf(action).length > 0 ? (
            <>
              <Departures action={action} open={open} />
              {stateLine}
            </>
          ) : null
        }
        busy={busy}
        current={current}
        {...(rowRef !== undefined ? { rowRef } : {})}
        rowTabIndex={rowTabIndex ?? 0}
        {...(onRowFocus !== undefined ? { onRowFocus } : {})}
        {...(onRowKeyDown !== undefined ? { onRowKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => onRowKeyDown(e, approveRow) } : {})}
        ariaLabel={facts.subject}
        {...departsId(action)}
        openLabel={t('attention.line.openLabel')}
        listItem={false}
      />
      {onAttach !== undefined && (
        <input
          ref={fileRef}
          type="file"
          hidden
          accept="application/pdf,image/*"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file !== undefined) onAttach(file);
          }}
        />
      )}
    </article>
  );
}

/**
 * Abgleichen on the full line: the postings on this bank's ledger account within 30 days carrying the line's
 * amount on its side (`general_ledger`, the same read as Bank's link chooser), one to pick.
 */
function EntryPick({ workspaceId, line, bankLedger, disabled, onPick }: { workspaceId: string; line: BankInboxLine; bankLedger: string; disabled: boolean; onPick: (entryId: string, date: string) => void }) {
  const { t } = useI18n();
  const { candidates, loading } = useLedgerLines(workspaceId, line, bankLedger);
  const fits = candidates.filter((c) => c.signedMinor === line.amountMinor);
  if (loading) return <p className="bz-fact">{t('lines.legs.loading')}</p>;
  if (fits.length === 0) return <p className="bz-fact">{t('lines.pick.noEntries')}</p>;
  return (
    <span className="bz-k bz-entry">
      <Select
        ariaLabel={t('lines.act.link')}
        value=""
        placeholder={t('lines.act.link')}
        options={fits.map((c) => ({ value: c.entryId, label: t('lines.pick.entry', { date: c.date === '' ? '' : formatDate(c.date), text: c.description ?? c.ref ?? c.entryId }) }))}
        popMinWidth={320}
        disabled={disabled}
        onChange={(v) => {
          const c = fits.find((x) => x.entryId === v);
          if (c !== undefined) onPick(c.entryId, c.date === '' ? '' : formatDate(c.date));
        }}
      />
    </span>
  );
}
