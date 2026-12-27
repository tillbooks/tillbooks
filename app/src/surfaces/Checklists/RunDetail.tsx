/**
 * A checklist's steps, one line each (closing-2, D313): the state, what it is, how it stands and until when, then a
 * chevron. The due step opens by itself and so shows its act; every other line opens below itself with its proof, what
 * it waits for and «Nicht zutreffend». The page «Abschluss» shows a group of a year's steps through the same list
 * (`items`), and «Andere Checklisten» a whole run.
 *
 * The words per item kind (finding 1): a system check is `erfüllt`, an agent verb item `erledigt`, a human attestation
 * `bestätigt am ... durch ...`, a skipped item `nicht zutreffend`, a stale sign-off `Freigabe hinfällig`, an excluded
 * row `entfällt`. Check and probe keys are tooltips, never on-screen text (finding 9). Item 8 of the MWST-Periode acts
 * through `vat_mark_filed` on `/mwst` and, for an actor without `vat_file`, renders disabled with the padlock reason,
 * never hidden (finding 2).
 *
 * NOTHING HERE POSTS. Every domain verb goes out through `onAct` to the surface, which calls it under its own gate; the
 * line flips by derivation on the next read (spec §10.1).
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { ChevronRightGlyph, DoneCheckGlyph, NotNeededGlyph, OpenRingGlyph } from '../../components/icons';
import { MissingRatesNote, missingRatesAnswer, useSealNotes } from './MissingRates';
import { PayoutSalesNote, payoutSalesAnswer } from './PayoutSales';
import { Tooltip } from '../../components/Tooltip';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { useT, formatDate, formatMoney } from '../../i18n';
import { useConsequence } from '../../lib/approval-tiers';
import { YearDrafts } from './YearDrafts';
import { AttestDialog, ConfirmActDialog, GvDialog, ReasonDialog, SignoffDialog } from './Dialogs';
import { ChoiceBody, PostingBody, PreviewBody, StatementsBody, ValidationBody, settlementRowsOf, useMoney, type SettlementRow } from './RowBodies';
import {
  ATTEST_ITEM_ID,
  BANK_TYPED_ITEM_ID,
  EXPORT_ITEM_ID,
  SEAL_ITEM_ID,
  STATUTORY_ITEMS,
  autostartTemplateOf,
  bankFigureExample,
  bankLinesOf,
  knownKey,
  periodTitle,
  todayIso,
  type ItemView,
  type RunView,
  type YearDraftView,
} from './model';
import { bookDayOf } from '../../lib/bookDay';

/** One domain-verb call; `input` may depend on the previous call's body (create, then post). */
export interface ActCall {
  verb: string;
  input: Record<string, unknown> | ((previous: Record<string, unknown> | null) => Record<string, unknown>);
}

export interface Evidence {
  kind: string;
  ref?: string;
  reason?: string;
}

export interface RunDetailProps {
  run: RunView;
  workspaceId: string;
  canManage: boolean;
  canFile: boolean;
  canPost: boolean;
  canPeriods: boolean;
  working: boolean;
  /** The run's base currency, read off the reads that carry it. */
  currency: string;
  /** The refusal code of the last write, keyed by the item it targeted. */
  refusal: { itemId: string | null; code: string; detail: string | null; kinds?: readonly YearDraftView[] } | null;
  onComplete: (itemId: string, evidence: Evidence | null) => void;
  onSkip: (itemId: string, reason: string | undefined) => void;
  onReopen: (itemId: string) => void;
  onAbandon: (reason: string | undefined) => void;
  onAct: (itemId: string, calls: ActCall[]) => void;
  /** The result the seal (`close_year`) answered in this session, with its unit; shown on the seal row. */
  sealResult?: { minor: number; currency: string } | null;
  onReload: () => void;
  /** Only these items, without the run's own words around them: a group of steps inside another page's step. */
  items?: readonly string[];
  /** The posting of these items has its own control above (the month's step bodies), so the line carries none. */
  postedAbove?: boolean;
  /** The day the step around these items already says: a line repeats no date it shares. */
  stepDue?: string | null;
  /** The surface's menu asked to abandon the run: the reason dialog is open. */
  abandoning?: boolean;
  onAbandoning?: (open: boolean) => void;
}

type Dialog =
  | { kind: 'attest'; item: ItemView }
  | { kind: 'gv'; item: ItemView }
  | { kind: 'skip'; item: ItemView }
  | { kind: 'signoff'; item: ItemView }
  | { kind: 'acknowledge'; item: ItemView }
  | { kind: 'act'; item: ItemView; title: string; body: ReactNode; verb: string; action: string; calls: ActCall[] }
  | null;

/** The verbs that need `manage_periods`; every other posting verb needs `post`. */
const PERIOD_VERBS = new Set(['lock_period', 'unlock_period', 'close_month', 'reopen_month', 'close_year']);

/** The pre-filled skip reasons the spec names (items 16 and 12a of the year close, item 6a). */
const SKIP_PREFILL: Record<string, string> = {
  treuhaender_handover: 'checklists.skip.prefill.treuhaender_handover',
  berichtigung_filed: 'checklists.skip.prefill.berichtigung_filed',
  bank_balance_typed: 'checklists.skip.prefill.bank_balance_typed',
  prior_year_comparison: 'checklists.skip.prefill.prior_year_comparison',
};

/**
 * The tax provision is drafted and booked in one click, so the person never saw the draft: they saw the proposal. The draft is
 * booked by its fingerprint only while it says what the proposal said, a create asked again answers it as it stands by then.
 */
function draftedAsShown(prev: Record<string, unknown> | null, proposed: Record<string, unknown> | null): Record<string, unknown> {
  const made = (prev?.provision ?? {}) as Record<string, unknown>;
  const same =
    proposed !== null &&
    made.provisionAccountNumber === proposed.provisionAccount &&
    made.expenseAccountNumber === proposed.expenseAccount &&
    ['reason', 'periodEnd', 'amountMinor', 'description'].every((k) => made[k] === proposed[k]);
  return { provisionId: made.id ?? '', seen: same && typeof made.fingerprint === 'string' ? made.fingerprint : '' };
}

function draftsOf(item: ItemView, run: RunView, key: 'accruals' | 'provisions'): Array<{ id: string; amountMinor: number; seen: string }> {
  const paired = item.previewOf === null ? null : run.items.find((i) => i.itemId === item.previewOf) ?? null;
  const rows = paired?.previewResult?.payload?.[key];
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null && r.status === 'draft' && typeof r.id === 'string')
    .map((r) => ({ id: r.id as string, amountMinor: typeof r.amountMinor === 'number' ? r.amountMinor : 0, seen: typeof r.fingerprint === 'string' ? r.fingerprint : '' }));
}

function idsOf(item: ItemView, key: string): string[] {
  const raw = item.probeResult?.detail[key];
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
}

/** Whether the line «Steuerrückstellung buchen» leads to a waiting draft: only an open line shows its act, and only to who may manage. */
export function offersTaxDraft(run: RunView, canManage: boolean): boolean {
  const item = run.items.find((i) => i.itemId === 'tax_provision_posted');
  return item !== undefined && canManage && run.status !== 'abandoned' && item.status === 'open' && item.probeResult?.found !== true && idsOf(item, 'draftIds').length > 0;
}

export function RunDetail({ run, workspaceId, canManage, canFile, canPost, canPeriods, working, currency, refusal, onComplete, onSkip, onReopen, onAbandon, onAct, onReload, sealResult = null, items, postedAbove = false, stepDue = null, abandoning = false, onAbandoning }: RunDetailProps) {
  const t = useT();
  const money = useMoney(currency);
  const [dialog, setDialog] = useState<Dialog>(null);
  const sealing = dialog?.kind === 'act' && dialog.verb === 'close_year';
  const missing = useSealNotes(workspaceId, sealing ? run.periodLabel : null);
  const [rateReason, setRateReason] = useState('');
  // Inside the page «Abschluss» an item's link to that very page leads nowhere, so it is left out.
  const shown = items === undefined ? run.items : run.items.filter((i) => items.includes(i.itemId)).map((i) => ({ ...i, deepLink: i.deepLink?.startsWith('/abschluss') ? null : i.deepLink, fixLink: i.fixLink?.startsWith('/abschluss') ? null : i.fixLink }));
  // The due step of what is shown: the run's own, else (a group the run is not at yet) its first one nothing holds back.
  const nextId = shown.some((i) => i.itemId === run.nextItemId) ? run.nextItemId : items === undefined ? null : (shown.find((i) => i.status === 'open' && i.blockedBy === null)?.itemId ?? null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(nextId === null ? [] : [nextId]));
  useEffect(() => {
    // The journey moves: the new due step opens by itself; what a person opened stays open.
    if (nextId !== null) setExpanded((prev) => (prev.has(nextId) ? prev : new Set([...prev, nextId])));
  }, [nextId]);
  const today = todayIso();
  const exportItem = run.items.find((i) => i.itemId === EXPORT_ITEM_ID) ?? null;
  const exportedAt = exportItem?.status === 'done' && exportItem.completedAt !== null ? bookDayOf(exportItem.completedAt) : null;
  const statementsItem = run.items.find((i) => i.signoffKind === 'statements_signoff') ?? null;
  const signedCreatedAt = statementsItem?.signoff?.createdAt;
  const signedAt = signedCreatedAt === undefined ? null : bookDayOf(signedCreatedAt);
  const refusalFor = (itemId: string | null): string | null => (refusal !== null && refusal.itemId === itemId ? refusal.code : null);
  const closeDialog = () => setDialog(null);
  const toggle = (itemId: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });

  const owner = (kind: string): string => t(`checklists.owner.${kind}`);
  const who = (kind: string | null, name: string | null): string => (kind === 'member' && name !== null ? name : t(`checklists.actor.${kind ?? 'unknown'}`));
  const resolved = (key: string, fallback: string, values?: Record<string, string>): string => (knownKey(key) ? t(key, values) : fallback);
  /**
   * A refusal on a row, in words (critic R4-3): the seal row's own refusals (the run's state, the
   * year's seal, a blocked row) and what changed since it was shown read as one sentence each; any other code keeps the generic
   * "Abgelehnt: {code}" line rather than inventing a sentence the engine did not mean.
   */
  const refusalText = (itemId: string, code: string): string =>
    itemId === BANK_TYPED_ITEM_ID && knownKey(`checklists.bankRefusal.${code}`)
      ? t(`checklists.bankRefusal.${code}`, { example: bankExample })
      : itemId === SEAL_ITEM_ID || code === 'draft_changed' || code === 'figures_changed' ? resolved(`checklists.sealRefusal.${code}`, t('checklists.error.refused', { code }), { year: refusal?.detail ?? '' }) : t('checklists.error.refused', { code });
  // The form the engine takes (§12.3): the amount alone where the book has one line, the account and its currency where it has several.
  const bankLines = bankLinesOf(run.items.find((i) => i.itemId === 'bank_balance_matches')?.validationResult?.figures) ?? [];
  const bankExample = bankLines.length === 0 ? '1234.50' : bankLines.length === 1 ? (bankFigureExample(bankLines).split(' ').pop() as string) : bankFigureExample(bankLines);
  const itemTitle = (item: ItemView): string => resolved(`checklists.item.${item.itemId}`, item.title);
  const checkLabel = (key: string): string => resolved(`checklists.check.${key}`, key);
  const verbLabel = (verb: string): string => resolved(`agent.verb.${verb}`, resolved(`checklists.verb.${verb}`, verb.replace(/_/g, ' ')));
  // D156: the engine's one consequence for the year seal (never null: close_year carries its own entry).
  const sealSentence = useConsequence('close_year') ?? '';
  const autostart = autostartTemplateOf(run.createdBy);

  const statusLabel = (item: ItemView): ReactNode => {
    if (item.status === 'excluded') return t('checklists.state.excluded');
    if (item.status === 'skipped') return t('checklists.state.skipped');
    if (item.status === 'done') {
      if (item.evidenceKind === 'check') return t('checklists.state.fulfilled');
      if (item.evidenceKind === 'validation') return item.signoff !== null ? t('checklists.state.acknowledged', { date: formatDate(item.signoff.createdAt), who: who(item.signoff.actorKind, item.signoff.actorName) }) : t('checklists.state.passed');
      if (item.evidenceKind === 'posting') return item.probeResult?.detail.nothingToSettle === true ? t('checklists.state.nothingToSettle') : t('checklists.state.posted');
      if (item.evidenceKind === 'choice') return item.choice?.source === 'derived' ? t('checklists.state.derived') : t('checklists.state.answered');
      if ((item.evidenceKind === 'filed_attestation' || item.signoffKind === 'gv_attestation') && item.signoff !== null) {
        return t('checklists.state.attested', { date: formatDate(item.signoff.evidenceRef.slice(0, 10)), who: who(item.signoff.actorKind, item.signoff.actorName) });
      }
      if (item.evidenceKind === 'signoff' && item.signoff !== null) {
        return t('checklists.state.signed', { date: formatDate(item.signoff.createdAt), who: who(item.signoff.actorKind, item.signoff.actorName) });
      }
      return item.completedAt === null ? t('checklists.state.done') : t('checklists.state.doneAt', { date: formatDate(item.completedAt), who: who(item.completedByKind, item.completedByName) });
    }
    if (item.stale) return t('checklists.state.stale');
    if (item.evidenceKind === 'check' && item.checkResult?.passed === null) return t('checklists.state.unavailable');
    if (item.evidenceKind === 'validation' && item.severity === 'warn' && item.validationResult?.result === 'fail') return t('checklists.state.warn');
    return t('checklists.state.open');
  };

  const blockedReasonId = (item: ItemView): string => `${item.runItemId}-blocked`;

  const note = (item: ItemView): ReactNode => {
    if (item.status === 'excluded' && item.excludedBy !== null) {
      const governing = run.items.find((i) => i.itemId === item.excludedBy?.itemId);
      return t('checklists.note.excludedBy', { item: governing === undefined ? item.excludedBy.itemId : itemTitle(governing) });
    }
    if (item.status === 'excluded' && item.validationResult?.reason === 'no_share_certificates') return t('checklists.validationReason.no_share_certificates');
    if (item.status === 'excluded') return t('checklists.note.excludedEmpty');
    if (item.status === 'skipped' && item.skipReason !== null) return t('checklists.note.skipped', { reason: item.skipReason });
    if (item.status === 'open' && item.blockedBy !== null) {
      return <span id={blockedReasonId(item)}>{t('checklists.note.blockedBy', { item: itemTitle(run.items.find((i) => i.itemId === item.blockedBy) ?? item) })}</span>;
    }
    if (item.status === 'open' && item.evidenceKind === 'check' && item.checkResult !== null) {
      if (item.checkResult.passed === null) return t('checklists.note.checkUnavailable', { check: checkLabel(item.checkResult.key) });
      if (item.checkResult.count !== null && item.checkResult.count > 0) return t('checklists.note.checkPending', { check: checkLabel(item.checkResult.key), count: item.checkResult.count });
      return t('checklists.note.checkFailed', { check: checkLabel(item.checkResult.key) });
    }
    if (item.status === 'open' && item.stale) return item.signoffKind === 'statements_signoff' ? t('checklists.note.staleStatements') : t('checklists.note.stale');
    if (item.status === 'open' && item.precondition !== null && item.preconditionResult?.passed !== true) {
      return t('checklists.note.preconditionOpen', { check: checkLabel(item.precondition) });
    }
    // The sealed year's one line (D152, 04.10.2026): the result `close_year` answered, in the unit it
    // named, read off that answer and never recomputed. Only in the session that sealed: the seal
    // probe carries no figure, so a later visit shows the done row without one.
    if (item.status === 'done' && item.itemId === SEAL_ITEM_ID && sealResult !== null) {
      return (
        <span data-testid="chk-year-result">
          {t('checklists.posting.yearResult')}: <span className="t-money">{formatMoney(sealResult.minor, sealResult.currency)}</span>
        </span>
      );
    }
    if (item.status === 'done' && item.evidenceKind === 'posting' && item.probeResult !== null && item.probeResult.entryIds.length > 0) {
      return t('checklists.note.entries', { entries: item.probeResult.entryIds.join(', ') });
    }
    return null;
  };

  const titleAside = (item: ItemView): ReactNode => {
    const key = item.check ?? item.probe ?? item.validation;
    if (key === null) return undefined;
    return (
      <Tooltip content={t('checklists.checkKey', { key })}>
        {/* An info mark from the icon language (K-22: no ⓘ dingbat), dim because it is a control. */}
        <span className="chk-check-glyph" tabIndex={0} aria-label={t('checklists.checkKey', { key })}>
          <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 11v5" />
            <path d="M12 8h.01" />
          </svg>
        </span>
      </Tooltip>
    );
  };

  const dueLabel = (item: ItemView): string | undefined => {
    // The law's term is for submitting the accounts, not for the organ's resolution.
    if (item.submitBy !== null) return t(item.submitBy.onlyIfRegistered ? 'checklists.dueSubmitIfRegistered' : 'checklists.dueSubmit', { date: formatDate(item.submitBy.date) });
    if (item.dueAt === null) return undefined;
    // Where an organ approves the accounts the law names no last day for the close itself.
    const byOrgan = item.itemId === 'year_sealed' && run.items.some((i) => i.itemId === 'accounts_approved' && i.status !== 'excluded');
    return STATUTORY_ITEMS.has(item.itemId) && !byOrgan ? t('checklists.dueStatutory', { date: formatDate(item.dueAt) }) : t('checklists.due', { date: formatDate(item.dueAt) });
  };

  /** Open the consequence confirm for a domain verb, then hand the calls to the surface. */
  const confirmAct = (item: ItemView, verb: string, calls: ActCall[], body: ReactNode) => {
    setDialog({ kind: 'act', item, title: verbLabel(verb), body, verb, action: verbLabel(verb), calls });
  };

  const needsRight = (verb: string): string | null => {
    if (PERIOD_VERBS.has(verb)) return canPeriods ? null : t('checklists.needsPeriods');
    return canPost ? null : t('checklists.needsPost');
  };

  /** The primary control of a posting row and its reversal, per verb (design S5). */
  const postingControls = (item: ItemView, isNext: boolean): { primary: ReactNode; reversal: ReactNode; perPeriod?: (row: SettlementRow) => ReactNode } => {
    const verb = item.verb ?? '';
    const primaryClass = isNext ? 'btn btn--primary btn--sm' : 'btn btn--secondary btn--sm';
    const disabledReason = needsRight(verb);
    const blocked = item.blockedBy !== null;
    const posted = item.probeResult?.found === true;
    const gate = (label: string, onClick: () => void, key: string, primary = true): ReactNode => (
      <span key={key} className="chk-act">
        <button type="button" className={primary ? primaryClass : 'btn btn--secondary btn--sm'} disabled={working || blocked || disabledReason !== null} aria-describedby={blocked ? blockedReasonId(item) : disabledReason !== null ? `${item.runItemId}-right` : undefined} onClick={onClick}>
          {label}
        </button>
        {disabledReason !== null && (
          <span id={`${item.runItemId}-right`} className="chk-disabled-reason">
            {disabledReason}
          </span>
        )}
      </span>
    );
    const reverseButton = (label: string, calls: ActCall[], body: ReactNode): ReactNode =>
      canManage && item.reverseVerb !== null ? (
        <button key="reverse" type="button" className="btn btn--secondary btn--sm" disabled={working || needsRight(item.reverseVerb) !== null} onClick={() => confirmAct(item, item.reverseVerb as string, calls, body)}>
          {label}
        </button>
      ) : null;
    const value = item.verbInputValue ?? run.periodLabel;
    switch (verb) {
      case 'post_fx_revaluation': {
        // Where the company revalues a day once (`closing.revalue_after_reversal`), a reversed one is offered no second time.
        const once = Array.isArray(item.probeResult?.detail.reversedBy) && item.probeResult.detail.again !== true;
        const runId = typeof item.probeResult?.detail.runId === 'string' ? (item.probeResult.detail.runId as string) : null;
        const shown = run.items.find((i) => i.itemId === item.previewOf)?.previewResult?.payload?.fingerprint;
        return {
          primary: posted || once ? null : gate(verbLabel(verb), () => confirmAct(item, verb, [{ verb, input: { periodEnd: value, ...(typeof shown === 'string' ? { seen: shown } : {}) } }], t('checklists.confirm.fx', { date: formatDate(value) })), 'fx'),
          reversal: posted && runId !== null ? reverseButton(t('checklists.act.undo'), [{ verb: 'fx_revaluation_reverse', input: { runId } }], t('checklists.confirm.undo')) : null,
        };
      }
      case 'asset_depreciation_run_post':
        return {
          primary: posted || item.deepLink === null ? null : (
            <Link key="dep" className={primaryClass} to={item.deepLink}>
              {t('checklists.act.openDepreciation')}
            </Link>
          ),
          reversal: posted && item.deepLink !== null ? (
            <Link key="dep-undo" className="btn btn--secondary btn--sm" to={item.deepLink}>
              {t('checklists.act.undoOnSurface')}
            </Link>
          ) : null,
        };
      case 'accrual_post': {
        const drafts = draftsOf(item, run, 'accruals');
        const total = drafts.reduce((s, d) => s + d.amountMinor, 0);
        const postedIds = idsOf(item, 'postedIds');
        return {
          primary: posted || drafts.length === 0 ? null : gate(t('checklists.act.postAccruals', { count: drafts.length }), () => confirmAct(item, verb, drafts.map((d) => ({ verb, input: { accrualId: d.id, seen: d.seen } })), t('checklists.confirm.batch', { count: drafts.length, total: money(total) })), 'acc'),
          reversal: posted && postedIds.length > 0 ? reverseButton(t('checklists.act.undo'), postedIds.map((id) => ({ verb: 'accrual_reverse', input: { accrualId: id } })), t('checklists.confirm.undoCount', { count: postedIds.length })) : null,
        };
      }
      case 'provision_post': {
        const postedIds = idsOf(item, 'postedIds');
        if (item.itemId === 'tax_provision_posted') {
          const paired = run.items.find((i) => i.itemId === item.previewOf);
          const draft = paired?.previewResult?.payload?.proposedDraft;
          const proposed = typeof draft === 'object' && draft !== null ? (draft as Record<string, unknown>) : null;
          // A draft waits already: it is posted where the drafts stand, never beside a second one made from the proposal.
          const drafted = idsOf(item, 'draftIds').length > 0;
          const amount = proposed !== null && typeof proposed.amountMinor === 'number' ? proposed.amountMinor : null;
          return {
            primary: posted || (proposed === null && !drafted) ? null : drafted ? (
              <Link key="tax-draft" className={primaryClass} to={`/abschluss?period=${run.periodLabel}&step=provisions`}>
                {t('checklists.act.openDraft')}
              </Link>
            ) : gate(t('checklists.act.postTaxProvision'), () => confirmAct(item, verb, [{ verb: 'provision_create', input: { ...proposed } }, { verb, input: (prev) => draftedAsShown(prev, proposed) }], t('checklists.confirm.taxProvision', { total: money(amount) })), 'tax'),
            reversal: posted && postedIds.length > 0 ? reverseButton(t('checklists.act.undo'), postedIds.map((id) => ({ verb: 'provision_reverse', input: { provisionId: id } })), t('checklists.confirm.undoCount', { count: postedIds.length })) : null,
          };
        }
        const drafts = draftsOf(item, run, 'provisions');
        const total = drafts.reduce((s, d) => s + d.amountMinor, 0);
        return {
          primary: posted || drafts.length === 0 ? null : gate(t('checklists.act.postProvisions', { count: drafts.length }), () => confirmAct(item, verb, drafts.map((d) => ({ verb, input: { provisionId: d.id, seen: d.seen } })), t('checklists.confirm.batch', { count: drafts.length, total: money(total) })), 'prov'),
          reversal: posted && postedIds.length > 0 ? reverseButton(t('checklists.act.undo'), postedIds.map((id) => ({ verb: 'provision_reverse', input: { provisionId: id } })), t('checklists.confirm.undoCount', { count: postedIds.length })) : null,
        };
      }
      case 'vat_settlement_post': {
        const rows = settlementRowsOf(item);
        if (rows.length === 0) {
          const settlementId = typeof item.probeResult?.detail.settlementId === 'string' ? (item.probeResult.detail.settlementId as string) : null;
          return {
            primary: posted ? null : gate(verbLabel(verb), () => confirmAct(item, verb, [{ verb, input: { period: value } }], t('checklists.confirm.settle', { period: periodTitle(value) })), 'vat'),
            reversal: posted && settlementId !== null ? reverseButton(t('checklists.act.undo'), [{ verb: 'vat_settlement_reverse', input: { settlementId } }], t('checklists.confirm.undo')) : null,
          };
        }
        const unsettled = rows.filter((r) => r.filed && !r.settled);
        return {
          primary: unsettled.length === 0 ? null : gate(t('checklists.act.settleAll', { count: unsettled.length }), () => confirmAct(item, verb, unsettled.map((r) => ({ verb, input: { period: r.label } })), t('checklists.confirm.settleAll', { periods: unsettled.map((r) => periodTitle(r.label)).join(', ') })), 'vat-all'),
          reversal: null,
          perPeriod: (row) =>
            row.filed && !row.settled ? (
              <button type="button" className="btn btn--secondary btn--sm" disabled={working || disabledReason !== null} onClick={() => confirmAct(item, verb, [{ verb, input: { period: row.label } }], t('checklists.confirm.settle', { period: periodTitle(row.label) }))}>
                {t('checklists.act.settle')}
              </button>
            ) : row.settled && row.settlementId !== null && canManage ? (
              <button type="button" className="btn btn--secondary btn--sm" disabled={working || disabledReason !== null} onClick={() => confirmAct(item, 'vat_settlement_reverse', [{ verb: 'vat_settlement_reverse', input: { settlementId: row.settlementId as string } }], t('checklists.confirm.undo'))}>
                {t('checklists.act.undo')}
              </button>
            ) : null,
        };
      }
      case 'lock_period':
        return {
          primary: posted ? null : gate(t('checklists.act.softLock'), () => confirmAct(item, verb, [{ verb, input: { period: value, kind: 'soft' } }], t('checklists.confirm.softLock', { period: value })), 'lock'),
          reversal: posted ? reverseButton(t('checklists.act.unlock'), [{ verb: 'unlock_period', input: { period: value } }], t('checklists.confirm.unlock')) : null,
        };
      case 'close_month':
        return {
          primary: posted ? null : gate(verbLabel(verb), () => confirmAct(item, verb, [{ verb, input: { period: value } }], t('checklists.confirm.closeMonth', { period: periodTitle(value) })), 'cm'),
          reversal: posted ? reverseButton(verbLabel('reopen_month'), [{ verb: 'reopen_month', input: { period: value } }], t('checklists.confirm.reopenMonth')) : null,
        };
      case 'close_year':
        // G22 §10.12 (D152, 04.10.2026): close_year refuses year_close_in_progress over an open run
        // unless the call names it, so the run's seal row sends its runId; the engine then seals only
        // when this row is unblocked. Same verb, same gate, same close-period dial.
        return {
          primary: posted ? null : gate(t('checklists.act.seal'), () => confirmAct(item, verb, [{ verb, input: { year: value, runId: run.runId } }], t('checklists.confirm.seal', { year: value })), 'seal'),
          reversal: null,
        };
      default:
        return { primary: null, reversal: null };
    }
  };

  /** The row's expanded body per kind; null for a kind with nothing to open (a check). */
  const body = (item: ItemView, isNext: boolean, controls: { primary: ReactNode; perPeriod?: (row: SettlementRow) => ReactNode } | null): ReactNode => {
    const disabled = working || !canManage;
    switch (item.evidenceKind) {
      case 'choice':
        return <ChoiceBody item={item} disabled={disabled} onAnswer={(optionId) => onComplete(item.itemId, { kind: 'choice', ref: optionId })} />;
      case 'preview':
        return <PreviewBody item={item} run={run} currency={currency} disabled={disabled || item.blockedBy !== null} onSeen={() => onComplete(item.itemId, null)} />;
      case 'posting':
        return <PostingBody item={item} run={run} currency={currency} primary={controls?.primary ?? null} perPeriod={controls?.perPeriod} consequence={item.itemId === SEAL_ITEM_ID ? sealSentence : undefined} />;
      case 'validation': {
        const warnOpen = item.severity === 'warn' && item.validationResult?.result === 'fail' && item.status === 'open';
        return (
          <ValidationBody
            item={item}
            currency={currency}
            onRecheck={onReload}
            acknowledge={
              warnOpen && canManage ? (
                <button type="button" className={isNext ? 'btn btn--primary btn--sm' : 'btn btn--secondary btn--sm'} disabled={working} onClick={() => setDialog({ kind: 'acknowledge', item })}>
                  {t('checklists.act.acknowledge')}
                </button>
              ) : null
            }
          />
        );
      }
      case 'signoff':
        if (item.signoffKind === 'statements_signoff') {
          return (
            <StatementsBody
              item={item}
              run={run}
              workspaceId={workspaceId}
              sign={
                canManage ? (
                  <button type="button" className={isNext ? 'btn btn--primary btn--sm' : 'btn btn--secondary btn--sm'} disabled={working || item.blockedBy !== null} aria-describedby={item.blockedBy !== null ? blockedReasonId(item) : undefined} onClick={() => setDialog({ kind: 'signoff', item })}>
                    {t('checklists.act.release')}
                  </button>
                ) : null
              }
            />
          );
        }
        return null;
      default:
        return null;
    }
  };

  const reopen = (item: ItemView): ReactNode => (
    <button key="reopen" type="button" className="btn btn--secondary btn--sm" disabled={working} onClick={() => onReopen(item.itemId)}>
      {t('checklists.act.reopen')}
    </button>
  );

  /** The row's actions: one primary at most, on the next open item; the rest secondary. */
  const actions = (item: ItemView, isNext: boolean, controls: { primary: ReactNode; reversal: ReactNode } | null): ReactNode => {
    // The word that a return was handed in keeps its period: it can be taken back while its run stands.
    if (run.status === 'abandoned') return run.stands === true && canManage && item.itemId === ATTEST_ITEM_ID && item.status === 'done' ? reopen(item) : null;
    const primary = isNext ? 'btn btn--primary btn--sm' : 'btn btn--secondary btn--sm';
    const out: ReactNode[] = [];
    if (!canManage) {
      if (item.status === 'open') out.push(<span key="lock" className="chk-disabled-reason">{t('checklists.needsManage')}</span>);
      if (item.deepLink !== null) out.push(<Link key="open" className="btn btn--secondary btn--sm" to={item.deepLink}>{t('checklists.act.open')}</Link>);
      return out;
    }
    if (item.status === 'excluded') return out;
    if (item.status === 'open') {
      if (item.evidenceKind === 'check' && item.itemId === 'period_locked') {
        if (canFile && item.blockedBy !== null) {
          out.push(<button key="mark" type="button" className={primary} disabled aria-describedby={blockedReasonId(item)}>{t('checklists.act.markFiled')}</button>);
        } else if (canFile) {
          out.push(<Link key="mark" className={primary} to={run.periodKind === 'vat_period' ? `/mwst?period=${encodeURIComponent(run.periodLabel)}` : '/mwst'}>{t('checklists.act.markFiled')}</Link>);
        } else {
          out.push(<button key="mark" type="button" className={primary} disabled aria-describedby={`${item.runItemId}-reason`}>{t('checklists.act.markFiled')}</button>);
          out.push(<span key="reason" id={`${item.runItemId}-reason`} className="chk-disabled-reason">{t('checklists.needsFile')}</span>);
        }
      } else if (item.evidenceKind === 'check') {
        // The year's drafts are several kinds of record: one act per kind, each to its own list.
        const waiting = item.checkResult?.kinds ?? [];
        if (waiting.length > 0) out.push(<YearDrafts key="kinds" kinds={waiting} />);
        else if (item.deepLink !== null) out.push(<Link key="open" className={primary} to={item.deepLink}>{t('checklists.act.resolve')}</Link>);
      } else if (item.evidenceKind === 'verb_result') {
        if (item.itemId === EXPORT_ITEM_ID) {
          out.push(<Link key="export" className={primary} to={run.periodKind === 'vat_period' ? `/mwst?period=${encodeURIComponent(run.periodLabel)}` : '/mwst'}>{t('checklists.act.export')}</Link>);
        } else {
          out.push(
            <button key="compute" type="button" className={primary} disabled={working || item.blockedBy !== null} aria-describedby={item.blockedBy !== null ? blockedReasonId(item) : undefined} onClick={() => onComplete(item.itemId, null)}>
              {item.verb === 'vat_return' ? t('checklists.act.compute') : t('checklists.act.run', { verb: verbLabel(item.verb ?? '') })}
            </button>,
          );
        }
      } else if (item.evidenceKind === 'filed_attestation') {
        out.push(
          <button key="attest" type="button" className={primary} disabled={working || item.blockedBy !== null} aria-describedby={item.blockedBy !== null ? blockedReasonId(item) : undefined} onClick={() => setDialog({ kind: 'attest', item })}>
            {t('checklists.act.attest')}
          </button>,
        );
      } else if (item.signoffKind === 'gv_attestation') {
        out.push(
          <button key="gv" type="button" className={primary} disabled={working || item.blockedBy !== null} aria-describedby={item.blockedBy !== null ? blockedReasonId(item) : undefined} onClick={() => setDialog({ kind: 'gv', item })}>
            {t('checklists.act.gv')}
          </button>,
        );
      } else if (item.evidenceKind === 'signoff' && item.signoffKind !== 'statements_signoff') {
        const preconditionOpen = item.precondition !== null && item.preconditionResult?.passed !== true;
        const blocked = item.blockedBy !== null || preconditionOpen;
        out.push(
          <button key="sign" type="button" className={primary} disabled={working || blocked} aria-describedby={preconditionOpen ? `${item.runItemId}-reason` : item.blockedBy !== null ? blockedReasonId(item) : undefined} onClick={() => setDialog({ kind: 'signoff', item })}>
            {item.itemId === 'settlement_booked' ? t('checklists.act.confirmPayment') : item.itemId === BANK_TYPED_ITEM_ID ? t('checklists.act.typeBalance') : t('checklists.act.sign')}
          </button>,
        );
        if (preconditionOpen && item.precondition !== null) {
          out.push(<span key="reason" id={`${item.runItemId}-reason`} className="chk-disabled-reason">{t('checklists.note.preconditionOpen', { check: checkLabel(item.precondition) })}</span>);
        }
      }
      if (item.deepLink !== null && item.evidenceKind !== 'check' && item.itemId !== EXPORT_ITEM_ID && item.itemId !== 'period_locked' && item.evidenceKind !== 'posting') {
        out.push(<Link key="open" className="btn btn--secondary btn--sm" to={item.deepLink}>{t('checklists.act.open')}</Link>);
      }
      if (!item.undeletable && item.evidenceKind !== 'check' && item.evidenceKind !== 'choice') {
        out.push(
          <button key="skip" type="button" className="btn btn--secondary btn--sm" disabled={working} onClick={() => setDialog({ kind: 'skip', item })}>
            {t('checklists.act.skip')}
          </button>,
        );
      }
      return out;
    }
    // done or skipped: reopen, except a live check or a posting (they flip by their probe; a posting offers its undo).
    if (item.evidenceKind === 'posting' && item.status === 'done') {
      if (controls?.reversal) out.push(controls.reversal);
      return out;
    }
    if (item.evidenceKind !== 'check' || item.status === 'skipped') {
      out.push(reopen(item));
    }
    return out;
  };

  const glyph = (item: ItemView): ReactNode =>
    item.status === 'done' ? <DoneCheckGlyph size={16} className="chk-line__ok" /> : item.status === 'open' ? <OpenRingGlyph size={16} /> : <NotNeededGlyph size={16} />;

  const line = (item: ItemView) => {
    const isNext = item.itemId === nextId;
    const rowRefusal = refusalFor(item.itemId);
    const controls = item.evidenceKind !== 'posting' ? null : postedAbove ? { primary: null, reversal: null } : postingControls(item, isNext);
    const open = expanded.has(item.itemId);
    const proof = item.status === 'done' && (item.evidenceKind === 'validation' || item.evidenceKind === 'posting');
    const rowBody = open && canManage && run.status !== 'abandoned' && (item.status === 'open' || proof) ? body(item, isNext, controls) : null;
    const due = item.status === 'open' && (item.dueAt !== stepDue || item.submitBy !== null) ? dueLabel(item) : undefined;
    const late = item.status === 'open' && item.dueAt !== null && item.dueAt < today;
    const noted = note(item);
    // An open posted row names its entries in its own body.
    const entriesBelow = rowBody !== null && item.evidenceKind === 'posting' && item.status === 'done' && item.itemId !== SEAL_ITEM_ID;
    return (
      <li
        key={item.runItemId}
        className="chk-line"
        data-item={item.itemId}
        data-status={item.status}
        data-kind={item.evidenceKind}
        data-stale={item.stale ? 'true' : undefined}
        data-expanded={open ? 'true' : undefined}
        aria-current={isNext ? 'step' : undefined}
      >
        <button type="button" className="chk-line__head" aria-expanded={open} aria-controls={`${item.runItemId}-body`} onClick={() => toggle(item.itemId)}>
          {glyph(item)}
          <span className="chk-line__title">{itemTitle(item)}</span>
          <span className="chk-line__state">{item.status === 'open' && item.blockedBy !== null ? t('checklists.state.waiting') : statusLabel(item)}</span>
          <span className="chk-line__due" data-late={late ? 'true' : undefined}>
            {due}
          </span>
          <ChevronRightGlyph size={16} className="chk-line__chev" />
        </button>
        {open && (
          <div id={`${item.runItemId}-body`} className="chk-line__body">
            {rowRefusal !== null && dialog === null ? (
              <>
                <p role="alert" className="chk-dialog-error">
                  {refusalText(item.itemId, rowRefusal)}
                </p>
                {(refusal?.kinds ?? []).length > 0 && (
                  <div className="chk-line__acts">
                    <YearDrafts kinds={refusal?.kinds ?? []} />
                  </div>
                )}
              </>
            ) : (
              noted !== null && !entriesBelow && <p className="chk-line__note">{noted}</p>
            )}
            {rowBody}
            <div className="chk-line__acts">
              {actions(item, isNext, controls)}
              <span className="chk-line__owner">
                {items === undefined && owner(item.ownerKind)}
                {titleAside(item)}
              </span>
            </div>
          </div>
        )}
      </li>
    );
  };

  return (
    <div className="chk-detail">
      {items === undefined && autostart !== null && (
        <p className="chk-detail-provenance" data-testid="chk-provenance">
          {t('checklists.detail.autostarted', { rule: t(`checklists.template.${autostart}`), date: run.createdAt === null ? '' : formatDate(bookDayOf(run.createdAt)) })} <Link className="link-inline" to="/automations">{t('checklists.detail.automations')}</Link>
        </p>
      )}
      {items === undefined && run.status === 'abandoned' && run.abandonReason !== null && (
        <p className="chk-detail-abandoned" role="note">
          {t('checklists.detail.abandoned', { reason: run.abandonReason })}
        </p>
      )}
      {items === undefined && run.superseded === true && (
        <p className="chk-detail-abandoned" role="note">
          {t('checklists.detail.superseded', { period: periodTitle(run.periodLabel) })}
        </p>
      )}
      {refusal !== null && refusal.itemId === null && !abandoning && (
        <p className="chk-dialog-error" role="alert">
          {t('checklists.error.refused', { code: refusal.code })}
        </p>
      )}
      <ol className="chk-journey" aria-label={t('checklists.detail.journey')}>
        {shown.map(line)}
      </ol>

      {dialog?.kind === 'attest' && (
        <AttestDialog
          open
          onClose={closeDialog}
          exportedAt={dialog.item.itemId === ATTEST_ITEM_ID ? exportedAt : null}
          today={today}
          portalUrl={t('checklists.attest.portalUrl')}
          refusal={refusalFor(dialog.item.itemId)}
          refusalDetail={refusal?.detail ?? null}
          working={working}
          onAttest={(date) => onComplete(dialog.item.itemId, { kind: 'filed_attestation', ref: date })}
        />
      )}
      {dialog?.kind === 'gv' && (
        <GvDialog
          open
          title={itemTitle(dialog.item)}
          onClose={closeDialog}
          today={today}
          signedAt={signedAt}
          refusal={refusalFor(dialog.item.itemId)}
          working={working}
          onAttest={(date, reason) => onComplete(dialog.item.itemId, reason === null ? { kind: 'gv_attestation', ref: date } : { kind: 'gv_attestation', ref: date, reason })}
        />
      )}
      {dialog?.kind === 'skip' && (
        <ReasonDialog
          open
          onClose={closeDialog}
          title={t('checklists.skip.title', { item: itemTitle(dialog.item) })}
          label={t('checklists.skip.reason')}
          consequence={t('checklists.skip.consequence')}
          action={t('checklists.skip.action')}
          workingLabel={t('checklists.skip.working')}
          refusal={refusalFor(dialog.item.itemId)}
          working={working}
          initialReason={SKIP_PREFILL[dialog.item.itemId] === undefined ? '' : t(SKIP_PREFILL[dialog.item.itemId] as string)}
          onConfirm={(reason) => onSkip(dialog.item.itemId, reason)}
        />
      )}
      {dialog?.kind === 'acknowledge' && (
        <ReasonDialog
          open
          onClose={closeDialog}
          title={t('checklists.acknowledge.title', { item: itemTitle(dialog.item) })}
          label={t('checklists.acknowledge.reason')}
          consequence={t('checklists.acknowledge.consequence')}
          action={t('checklists.act.acknowledge')}
          workingLabel={t('checklists.acknowledge.working')}
          refusal={refusalFor(dialog.item.itemId)}
          working={working}
          initialReason={dialog.item.itemId === 'umsatzabstimmung' ? t('checklists.acknowledge.prefillReviewed') : ''}
          lead={<p>{dialog.item.validationResult?.explanation ?? ''}</p>}
          onConfirm={(reason) => onComplete(dialog.item.itemId, reason === undefined ? { kind: 'signoff' } : { kind: 'signoff', ref: reason })}
        />
      )}
      {dialog?.kind === 'signoff' && dialog.item.signoffKind === 'statements_signoff' && (
        <SignoffDialog
          open
          onClose={closeDialog}
          title={t('checklists.release.title', { period: run.periodLabel })}
          consequence={t('checklists.release.consequence')}
          needsReference={false}
          refusal={refusalFor(dialog.item.itemId)}
          working={working}
          onConfirm={() => onComplete(dialog.item.itemId, { kind: 'statements_signoff' })}
        />
      )}
      {dialog?.kind === 'signoff' && dialog.item.signoffKind !== 'statements_signoff' && (
        <SignoffDialog
          open
          onClose={closeDialog}
          title={t('checklists.signoff.title', { item: itemTitle(dialog.item) })}
          consequence={dialog.item.itemId === 'settlement_booked' ? t('checklists.signoff.consequencePayment') : dialog.item.itemId === BANK_TYPED_ITEM_ID ? t('checklists.signoff.consequenceBalance') : t('checklists.signoff.consequenceReview')}
          needsReference={dialog.item.requiresEvidenceRef}
          referenceLabel={dialog.item.itemId !== BANK_TYPED_ITEM_ID ? undefined : bankLines.length > 1 ? t('checklists.signoff.balanceLabelEach') : t('checklists.signoff.balanceLabel', { currency: bankLines[0]?.currency ?? currency })}
          referenceHint={dialog.item.itemId === BANK_TYPED_ITEM_ID ? t('checklists.signoff.balanceHint', { example: bankExample }) : undefined}
          refusalWords={dialog.item.itemId === BANK_TYPED_ITEM_ID && refusal !== null ? refusalText(BANK_TYPED_ITEM_ID, refusal.code) : undefined}
          refusal={refusalFor(dialog.item.itemId)}
          working={working}
          onConfirm={(reference) => onComplete(dialog.item.itemId, reference === null ? null : { kind: 'signoff', ref: reference })}
        />
      )}
      {dialog?.kind === 'act' && (
        <ConfirmActDialog
          open
          onClose={closeDialog}
          title={dialog.title}
          body={
            <>
              {dialog.body}
              {sealing && missing.sales !== null && <PayoutSalesNote sales={missing.sales} currency={currency} />}
              {sealing && missing.rates !== null && <MissingRatesNote rates={missing.rates} reason={rateReason} onReason={setRateReason} />}
            </>
          }
          consequence={dialog.verb === 'close_year' ? <p className="chk-consequence chk-consequence--seal">{sealSentence}</p> : <ConsequenceLine verb={dialog.verb} />}
          action={!sealing || (missing.rates === null && missing.sales === null) ? dialog.action : t(missing.rates?.mode === 'refuse' ? 'checklists.seal.override' : 'checklists.seal.anyway')}
          refusal={refusalFor(dialog.item.itemId)}
          working={working || missing.loading}
          onConfirm={() => {
            const answer = sealing ? { ...missingRatesAnswer(missing.rates, rateReason), ...payoutSalesAnswer(missing.sales) } : {};
            const calls = dialog.calls.map((c) => (c.verb === 'close_year' && typeof c.input !== 'function' ? { ...c, input: { ...c.input, ...answer } } : c));
            const itemId = dialog.item.itemId;
            setDialog(null);
            onAct(itemId, calls);
          }}
        />
      )}
      {abandoning && (
        <ReasonDialog
          open
          onClose={() => onAbandoning?.(false)}
          title={t('checklists.abandon.title', { period: periodTitle(run.periodLabel) })}
          label={t('checklists.abandon.reason')}
          consequence={t('checklists.abandon.consequence')}
          action={t('checklists.abandon.action')}
          workingLabel={t('checklists.abandon.working')}
          refusal={refusalFor(null)}
          working={working}
          danger
          onConfirm={onAbandon}
        />
      )}
    </div>
  );
}
