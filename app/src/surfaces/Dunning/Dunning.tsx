/**
 * A15, Mahnwesen (`/dunning`): propose, review, issue, send. The batch surface over A16's overdue
 * open items.
 *
 * ONE PRIMARY ACTION, AND IT IS THE PROPOSE. "Mahnlauf vorschlagen" is the header's primary and the
 * whole entry to the flow; Ausstellen and Versenden are the commitments and live ON the run they
 * commit. Ausstellen books the Mahngebühr when the run carries a fee not yet on the ledger, and only
 * then is it the tinted `.btn--accent`, the one role that button keeps (K-08, D137: the commit of a
 * money write); its C8 twin, Gebühr nachbuchen, always books. Versenden mails letters and books
 * nothing, so it is secondary.
 *
 * THE HUMAN CLICK IS THE P8 CONFIRMATION. `issue_dunning_run` and `send_dunning_run` are
 * draft-by-default in the engine; this surface passes `confirmed: true` from the button because a
 * person at the button has already decided (the Files-delete idiom). An agent calling the same
 * verbs without the dial is refused: the gate is the engine's, this is just the honest client.
 *
 * EVERY FIGURE IS THE ENGINE'S. Levels, days overdue, open amounts, fees and interest notes render
 * from the run's frozen rows; nothing is computed here. Status is the shared `Status` word (K-22) and
 * the level a numbered chip, never colour alone. A24's courtesy gates pre-disable what the role cannot do
 * (`dun` for propose/issue, `dun`+`send` for send, `manage_settings` for the policy), and the
 * engine's refusal remains the real gate.
 *
 * D118 B2 primitives: the page header is the shared `SurfaceHeader`, and both tables (the current
 * run's review and the run history) are the shared `DataTable`, so the frame overflow, sticky
 * header, density tokens and tabular money alignment stop being hand-rolled here. The `dun`
 * consequence sentence rides the shared `ConsequenceLine` (C4) beside the commit, so the operator
 * reads the SAME words an approver reads when clearing an agent's proposal of the same write. There
 * is no confirm Modal and no DetailDrawer: the commit button IS the P8 confirmation (the Files-delete
 * idiom, unchanged), and the run review is the surface's persistent primary panel, not a peek-detail.
 *
 * A LIST NEVER OPENS ITSELF (D152 rule 5, the /bank B2 pattern). The Mahnläufe list leads and no run
 * is open on load: a run opens by a click on its row (or Enter/Space on the focused row), by the hub's
 * deep link (`?runId=`, what a Pendenz's "Mahnlauf prüfen" names) or by proposing one, and its review
 * card renders under the list, so the row that was clicked does not move. A second click closes it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useCan, CAP } from '../../lib/capabilities';
import { useT, formatMoney, formatDate } from '../../i18n';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { StackedRows } from '../../components/StackedRows';
import { HeaderStrip } from '../../components/HeaderFilter';
import { usePhoneRows, useTableList, type TableColumn } from '../../components/TableList';
import { Field } from '../../components/Field';
import { DateField } from '../../components/DateField';
import { IconButton } from '../../components/IconButton';
import { Select } from '../../components/Select';
import { HeadCurrency, SignedAmount } from '../../components/SignedAmount';
import { ConsequenceLine } from '../../components/ConsequenceLine';
import { Modal } from '../../components/Modal';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Provenance } from '../../components/Provenance';
import { Status, type StatusKind } from '../../components/Status';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton } from '../../components/states';
import { PageExplain } from '../../components/PageExplain';
import { useIdempotencyKey } from '../../lib/idempotency';
import { ConfigPanel, type FeeAccountOption } from './ConfigPanel';
import { useRunChanges, type ReviewRow } from './RunChanges';
import { DecisionToast, type ToastState } from '../Agent/DecisionToast';
// The book's zone seam (re-cut): the Studio's one zone, read at call time; this surface keeps no copy of its own.
import { bookToday } from '../../lib/bookDay';
import {
  droppedByAgreement,
  parseConfig,
  parseNamed,
  parseRun,
  parseRuns,
  parsePostingRefusal,
  type PostingChange,
  type DunningConfigView,
  type DunningCredit,
  type DunningItemChange,
  type DunningLetterDate,
  type DunningRefreezeMode,
  type DunningRefreezeOverride,
  type DunningLevelConfig,
  type DunningNamed,
  type DunningRunSummary,
  type DunningRunView,
} from './model';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import './Dunning.css';


/** The discard confirmation is consequential, so it is the alertdialog variant (the DataBackup shape). */
const ALERT_DIALOG = 'alertdialog' as const;

interface SavedViewOption {
  id: string;
  name: string;
}

export function Dunning() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [params, setParams] = usePageParams();
  const viewParam = params.get('view');

  const [config, setConfig] = useState<DunningConfigView | null>(null);
  const [runs, setRuns] = useState<DunningRunSummary[] | null>(null);
  const [current, setCurrent] = useState<DunningRunView | null>(null);
  /**
   * Which run the review card shows. Null means NONE (D152 rule 5): a fresh visit opens nothing, and
   * only a deep link (`?runId=`, the attention hub's link) selects before the person acts. A link
   * that arrives while the surface is mounted opens its run too.
   */
  const runParam = params.get('runId');
  const [selectedRunId, setSelectedRunId] = useState<string | null>(runParam);
  useEffect(() => {
    if (runParam !== null) setSelectedRunId(runParam);
  }, [runParam]);
  /**
   * The person's own choice. It retires the deep link (`?runId=` is dropped, replacing the history
   * entry, the saved view kept), so a run they closed stays closed and the same link opens it again.
   */
  /**
   * The run the person just proposed (new, or the existing one for the date). It opens even when the
   * saved view in force does not list it (critic F3): the propose is the person's act, and dropping
   * their view to show it would throw away the context they chose. Any other choice clears it.
   */
  const proposedRef = useRef<string | null>(null);
  const choose = useCallback(
    (runId: string | null) => {
      proposedRef.current = null;
      setSelectedRunId(runId);
      if (params.has('runId')) {
        const next = new URLSearchParams(params);
        next.delete('runId');
        setParams(next, { replace: true });
      }
    },
    [params, setParams],
  );
  const [savedViews, setSavedViews] = useState<SavedViewOption[]>([]);
  const [feeAccounts, setFeeAccounts] = useState<FeeAccountOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  /** A verb-level note the last action produced: nothing overdue, transport missing, fee skipped. */
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** US-A15.33: what a change of one reminder says, with its way back. */
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastSeq = useRef(0);
  const say = useCallback((next: Omit<ToastState, 'id'>) => setToast({ id: (toastSeq.current += 1), ...next }), []);
  const doneSaying = useCallback(() => setToast(null), []);
  /** Whether the policy disclosure stands open. Seeded once from the config, then owned by the operator. */
  const [configOpen, setConfigOpen] = useState(false);
  const configSeeded = useRef(false);

  // §H-TENANT (critic round 2): a workspace switch does not remount the surface, so nothing chosen,
  // read or said in the workspace just left may survive into the next one: not the open run, not its
  // card (whose Ausstellen would send the old run's id under the new workspace), not a note. Reset
  // during render (React's "adjust state when a prop changes"), so no effect runs with the old run.
  // The first workspace (null -> id at boot) is not a switch: a hub link made before it resolved stays.
  const liveWorkspace = useRef(workspaceId);
  liveWorkspace.current = workspaceId;
  const [shownWorkspace, setShownWorkspace] = useState(workspaceId);
  if (shownWorkspace !== workspaceId) {
    setShownWorkspace(workspaceId);
    if (shownWorkspace !== null) {
      setSelectedRunId(null);
      setCurrent(null);
      setNote(null);
      setBusy(null);
    }
  }
  // The by-id exception of a propose and the one-time policy seeding belong to the workspace they
  // were made in. Declared before the load effect, so it runs first on a switch.
  useEffect(() => {
    proposedRef.current = null;
    configSeeded.current = false;
  }, [workspaceId]);

  const canDun = useCan(CAP.dun);
  const canSend = useCan(CAP.send);
  // The engine asserts `post` before a fee-bearing issue (the unlock_period shape); the courtesy
  // gate mirrors it so the refusal is told BEFORE the click (critic N2).
  const canPost = useCan(CAP.post);
  const canCancel = useCan(CAP.cancelBookings);

  // Every load is numbered; only the latest may answer, and never one begun under another workspace
  // (an issue's re-read that returns after a switch would otherwise paint the old workspace's runs).
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    if (liveWorkspace.current !== workspaceId) return;
    const mine = ++loadSeq.current;
    const stale = () => mine !== loadSeq.current || liveWorkspace.current !== workspaceId;
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const [configResp, runsResp, viewsResp, accountsResp] = await Promise.all([
      client.call('get_dunning_config', { workspaceId }),
      client.call('list_dunning_runs', { workspaceId, ...(viewParam === null ? {} : { savedViewId: viewParam }) }),
      client.call('list_saved_views', { workspaceId, entityKind: 'dunning_run' }),
      client.call('list_accounts', { workspaceId }),
    ]);
    if (stale()) return;
    if (isErr(configResp.body) || isErr(runsResp.body)) {
      const firstError = isErr(configResp.body) ? configResp : runsResp;
      if ((firstError.body as { error?: string }).error === 'permission_denied' || firstError.status === 403) {
        setDenied(true);
      } else {
        setFailed(true);
      }
      setLoading(false);
      return;
    }
    const parsedConfig = parseConfig(configResp.body);
    const parsedRuns = parseRuns(runsResp.body);
    if (parsedConfig === null || parsedRuns === null) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setConfig(parsedConfig);
    setRuns(parsedRuns);

    // The option reads are OTHER capabilities' verbs (A01, G00): a failure narrows the form,
    // never the surface. There is deliberately NO tax-code read any more: the fee's VAT follows
    // the chased invoice automatically (D69), so there is nothing here to pick.
    if (!isErr(viewsResp.body) && Array.isArray(viewsResp.body.savedViews)) {
      setSavedViews(
        (viewsResp.body.savedViews as { viewId?: unknown; name?: unknown }[])
          .map((v) => ({ id: String(v.viewId ?? ''), name: String(v.name ?? '') }))
          .filter((v) => v.id.length > 0),
      );
    }
    if (!isErr(accountsResp.body) && Array.isArray(accountsResp.body.accounts)) {
      setFeeAccounts(
        (accountsResp.body.accounts as { id: string; number: string; name: string; type: string }[])
          .filter((a) => a.type === 'income')
          .map((a) => ({ id: a.id, number: a.number, name: a.name })),
      );
    }
    // Every row opens its run (the history used to be a list of rows that opened nothing, which made
    // every earlier Mahnlauf unreachable: its letters could not be reprinted, and a reminder is the
    // evidence of what was demanded). No run is opened FOR the person (D152 rule 5): a selection that
    // has fallen out of the list (a filter changed) closes the card rather than opening another run.
    const wanted =
      selectedRunId !== null && (parsedRuns.some((r) => r.runId === selectedRunId) || selectedRunId === proposedRef.current)
        ? selectedRunId
        : null;
    if (wanted !== null) {
      const detail = await client.call('get_dunning_run', { workspaceId, runId: wanted });
      if (stale()) return;
      // A failed read never leaves the previous run's card live (critic round 2): no card at all.
      setCurrent(isErr(detail.body) ? null : parseRun(detail.body));
    } else {
      setCurrent(null);
    }
    setLoading(false);
  }, [client, workspaceId, viewParam, selectedRunId]);

  useEffect(() => {
    void load();
  }, [load]);

  // An unconfigured policy is the one thing that stops this surface working, so the panel shows
  // itself. Once. Every later read leaves the disclosure exactly where the operator put it.
  useEffect(() => {
    if (config === null || configSeeded.current) return;
    configSeeded.current = true;
    setConfigOpen(!config.configured);
  }, [config]);

  /**
   * Critic N1 (D161.3): the propose key is one question per page visit, so after a discard it would
   * replay the stored answer, the run just discarded, and the surface would open a run that no longer
   * exists. Each successful discard asks a new question: the counter moves the key.
   */
  const [discardCount, setDiscardCount] = useState(0);
  const proposeKey = useIdempotencyKey([workspaceId, 'propose', discardCount]);
  const propose = async () => {
    if (workspaceId === null) return;
    setBusy('propose');
    setNote(null);
    const response = await client.call('propose_dunning_run', { workspaceId, idempotencyKey: proposeKey });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    setBusy(null);
    if (isErr(response.body)) {
      setNote(t('dunning.error.action'));
      return;
    }
    if (response.body.runId === null) {
      const left = parseNamed(response.body.notReminded).map((n) => `${n.number ?? ''} (${leftWords(n, t)})`);
      setNote(
        left.length > 0
          ? t('dunning.allLeftOut', { list: left.join(', ') })
          : t(response.body.reason === 'credit_covers' ? 'dunning.allCovered' : 'dunning.noOverdue'),
      );
      return;
    }
    // The engine dedupes on the asOf date: a second propose for the same day returns the run that
    // already exists, flagged `existing: true`. Without this note the click was a silent no-op
    // (the button did something, said nothing, and changed nothing on screen), so the surface now
    // says so and puts that run into the working set.
    if (response.body.existing === true) {
      choose(String(response.body.runId));
      proposedRef.current = String(response.body.runId);
      setNote(t('dunning.alreadyProposed'));
      return;
    }
    // The person proposed this run, so it is the one to review: open it. A changed selection reloads
    // through the effect; the same one (re-proposed while open) needs the explicit re-read.
    const proposedId = String(response.body.runId);
    if (proposedId === selectedRunId) {
      proposedRef.current = proposedId;
      void load();
    } else {
      choose(proposedId);
      proposedRef.current = proposedId;
    }
  };

  const issueKey = useIdempotencyKey([workspaceId, 'issue', current?.runId ?? '']);
  /**
   * The C8 recovery reaches `issue_dunning_run` too, and it is a DIFFERENT QUESTION, so it carries a
   * different key. Under the issue key it was not a recovery at all: `rememberIdempotent` keys on
   * `(workspace, verb, key)` and fingerprints no input, so the second call replayed the first
   * issue's memoised answer, the surface reported success, and not one Rappen of the deferred
   * Mahngebühr ever reached the ledger. This is the shared idempotency law's own rule (one key per
   * question) applied where two questions happened to share a verb.
   */
  const recoverFeeKey = useIdempotencyKey([workspaceId, 'recover-fee', current?.runId ?? '']);
  const issue = async (intent: 'issue' | 'recover-fee' = 'issue') => {
    if (workspaceId === null || current === null) return;
    setBusy(intent);
    setNote(null);
    const response = await client.call('issue_dunning_run', {
      workspaceId,
      runId: current.runId,
      // The human at this button is the P8 confirmation.
      confirmed: true,
      idempotencyKey: intent === 'issue' ? issueKey : recoverFeeKey,
    });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    setBusy(null);
    const dropped = droppedByAgreement(response.body)
      .map((d) => `${current.items.find((i) => i.documentId === d.documentId)?.number ?? ''} (${t(`dunning.left.${d.key}`)})`)
      .join(', ');
    if (isErr(response.body)) {
      const code = response.body.error;
      // `recovery_needs_its_own_key` IS reachable from here, despite the separate recovery key
      // above, and it is worth saying where from: the lost-response window. `Ausstellen` renders
      // only while the run reads `proposed`, so if the issue landed and its response was lost, the
      // surface still shows that button and the next click arrives under the SAME issue key, on a
      // run that is already issued with its fee deferred. The engine refuses to guess whether that
      // is a retry or a recovery request, which is correct, and the operator must not be told
      // "try again": the key is stable per question, so a retry repeats the refusal for ever.
      // The reload puts the run's real state on screen, where "Gebühr nachbuchen" is waiting.
      if (code === 'recovery_needs_its_own_key') {
        setNote(t('dunning.alreadyIssuedUseRecovery'));
        void load();
        return;
      }
      setNote(
        code === 'needs_creditor_address'
          ? t('dunning.needsCreditorAddress')
          : code === 'nothing_to_issue' && dropped !== ''
            ? t('dunning.nothingToIssueLeft', { list: dropped })
          : code === 'nothing_to_issue'
            ? t(response.body.reason === 'credit_covers' ? 'dunning.issueAllCovered' : 'dunning.nothingToIssue')
            : code === 'period_locked'
              ? t('dunning.feeStillLocked')
              : t('dunning.error.action'),
      );
      return;
    }
    if ((response.body as { feeSkippedReason?: string | null }).feeSkippedReason === 'period_locked') {
      setNote(t('dunning.feeSkippedLockedPeriod'));
    } else if (dropped !== '') {
      setNote(t('dunning.issuedWithout', { list: dropped }));
    }
    void load();
  };

  /**
   * D161.3: discard a PROPOSED run and free its day. One key per run and question, like the issue.
   * The engine re-checks the status inside its transaction, so a run issued meanwhile is refused and
   * the reload shows it issued.
   */
  const discardKey = useIdempotencyKey([workspaceId, 'discard', current?.runId ?? '']);
  const discard = async () => {
    if (workspaceId === null || current === null) return;
    setBusy('discard');
    setNote(null);
    const response = await client.call('discard_dunning_run', {
      workspaceId,
      runId: current.runId,
      idempotencyKey: discardKey,
    });
    if (liveWorkspace.current !== workspaceId) return;
    setBusy(null);
    if (isErr(response.body)) {
      setNote(response.body.error === 'invalid_transition' ? t('dunning.discardNotProposed') : t('dunning.error.action'));
      void load();
      return;
    }
    choose(null);
    setCurrent(null);
    setDiscardCount((n) => n + 1);
    setNote(t('dunning.discarded'));
    void load();
  };

  /**
   * D169: reverse the run's Mahngebühr. One key per run and question; the engine refuses a settled or
   * already reversed fee by name and writes nothing, and the reload shows the run's real state.
   */
  const reverseFeeKey = useIdempotencyKey([workspaceId, 'reverse-fee', current?.runId ?? '']);
  const reverseFee = async (reason: string | undefined, override: DunningRefreezeOverride | null) => {
    if (workspaceId === null || current === null) return;
    setBusy('reverse-fee');
    setNote(null);
    const response = await client.call('dunning_fee_reverse', {
      workspaceId,
      runId: current.runId,
      // D204: a reason travels only when the person wrote one; the override is audited either way.
      ...(reason === undefined ? {} : { reason }),
      ...(override === null ? {} : override),
      idempotencyKey: reverseFeeKey,
    });
    if (liveWorkspace.current !== workspaceId) return;
    setBusy(null);
    if (isErr(response.body)) {
      const code = response.body.error;
      setNote(
        code === 'fee_settled'
          ? t('dunning.feeSettled')
          : code === 'already_reversed'
            ? t('dunning.feeAlreadyReversed')
            : code === 'period_locked'
              ? t('dunning.feeStillLocked')
                : t('dunning.error.action'),
      );
      void load();
      return;
    }
    setNote(t('dunning.feeReversed'));
    void load();
  };

  const sendKey = useIdempotencyKey([workspaceId, 'send', current?.runId ?? '']);
  const send = async () => {
    if (workspaceId === null || current === null) return;
    setBusy('send');
    setNote(null);
    const response = await client.call('send_dunning_run', {
      workspaceId,
      runId: current.runId,
      confirmed: true,
      idempotencyKey: sendKey,
    });
    if (liveWorkspace.current !== workspaceId) return; // the answer belongs to the workspace just left
    setBusy(null);
    if (isErr(response.body)) {
      const code = response.body.error;
      setNote(
        code === 'needs_email_config' || code === 'needs_email_transport'
          ? t('dunning.needsEmailTransport')
          : t('dunning.error.action'),
      );
      return;
    }
    // US-A16.22: a letter held for more time that could not be taken back stays held; the person is told what frees it.
    const held = (response.body.heldForMoreTime ?? []) as { reason?: string }[];
    const outcomes = (response.body.outcomes ?? []) as { outcome?: string }[];
    if (outcomes.some((o) => o.outcome === 'needs_email_config' || o.outcome === 'needs_email_transport')) setNote(t('dunning.needsEmailTransport'));
    if (held.length > 0) setNote(t(held.some((h) => h.reason === 'fee_shared') ? 'dunning.heldFeeShared' : held.every((h) => h.reason === 'agreed_while_sending') ? 'dunning.heldWhileSending' : 'dunning.heldNotTakenBack'));
    void load();
  };

  // D254 item 5: a letter the person mailed themselves is marked as sent by post, with its day. One key per
  // question (the run, the debtor, the day, the reason): a re-click after a lost answer is one write.
  // Owner answer C: a letter whose invoices changed since issue is refused naming the changes; the dialog then stays
  // open, shows them and asks for the reason that records it anyway.
  const postKeys = useRef(new Map<string, string>());
  const markPosted = async (debtorId: string, postedOn: string, reason?: string): Promise<PostingChange[] | null> => {
    if (workspaceId === null || current === null) return null;
    const question = JSON.stringify([workspaceId, current.runId, debtorId, postedOn, reason ?? null]);
    const idempotencyKey = postKeys.current.get(question) ?? crypto.randomUUID();
    postKeys.current.set(question, idempotencyKey);
    setBusy('post');
    setNote(null);
    const response = await client.call('mark_dunning_letter_posted', {
      workspaceId,
      runId: current.runId,
      debtorId,
      postedOn,
      ...(reason === undefined ? {} : { reason }),
      idempotencyKey,
    });
    if (liveWorkspace.current !== workspaceId) return null;
    setBusy(null);
    const changed = parsePostingRefusal(response.body);
    if (changed !== null) return changed;
    if (isErr(response.body)) {
      const code = response.body.error;
      setNote(
        code === 'already_sent' || code === 'already_posted'
          ? t('dunning.postedAlready')
          : code === 'letter_held_for_more_time' || code === 'letter_taken_back'
            ? t('dunning.postedMoreTime')
          : code === 'invalid_input'
            ? t('dunning.postedDateInvalid')
            : t('dunning.error.action'),
      );
      void load();
      return null;
    }
    setNote(t('dunning.postedDone'));
    void load();
    return null;
  };

  const downloadLetter = async (debtorId: string, debtorName: string | null) => {
    if (workspaceId === null || current === null) return;
    const response = await client.call('get_dunning_pdf', { workspaceId, runId: current.runId, debtorId });
    if (liveWorkspace.current !== workspaceId) return;
    if (isErr(response.body)) {
      setNote(t('dunning.error.action'));
      return;
    }
    const letter = (response.body as Record<string, unknown>).pdf as { base64?: unknown } | undefined;
    if (letter === undefined || typeof letter.base64 !== 'string') {
      setNote(t('dunning.error.action'));
      return;
    }
    const bytes = Uint8Array.from(atob(letter.base64), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `mahnung-${current.runDate}-${debtorName ?? debtorId}.pdf`;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const settled = !loading && !failed && runs !== null && config !== null;
  const history = useMemo(() => runs ?? [], [runs]);

  // The history columns for the shared DataTable. Every row OPENS its run into the review panel (K-21:
  // the row is the control, named "Mahnlauf vom … öffnen"). Without that the history was a list of
  // dates that did nothing, so an earlier Mahnlauf could not be reviewed and its letters could not be
  // reprinted: a reminder is the evidence of what was demanded. The open run wears the selection pill
  // and reports `aria-current` (`isRowCurrent`), so which run is open is never the tint alone. Debtor
  // and item counts are numeric, right-aligned tabular figures.
  const historyColumns: DataTableColumn<DunningRunSummary>[] = [
    {
      key: 'runDate',
      header: t('dunning.column.runDate'),
      render: (run) => formatDate(run.runDate),
    },
    {
      key: 'status',
      header: t('dunning.column.status'),
      render: (run) => (
        <>
          <StatusChip status={run.status} />
          {run.feeSkippedReason !== null && (
            <span className="dunning-dim"> {t('dunning.feeSkippedShort')}</span>
          )}
        </>
      ),
    },
    { key: 'debtors', header: t('dunning.column.debtors'), numeric: true, render: (run) => run.debtorCount },
    { key: 'items', header: t('dunning.column.items'), numeric: true, render: (run) => run.itemCount },
    {
      key: 'maxLevel',
      header: t('dunning.column.maxLevel'),
      render: (run) => (run.maxLevel > 0 ? <LevelChip level={run.maxLevel} /> : null),
    },
  ];

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('dunning.error.permissionDenied.read')} />;

  return (
    <section className="dunning" aria-labelledby="dunning-title">
      <SurfaceHeader
        title={t('dunning.title')}
        titleId="dunning-title"
        count={settled ? history.length : undefined}
        help={<SurfaceHelp surface="Dunning" />}
        actions={
          <button
            type="button"
            className="btn btn--primary"
            disabled={!canDun || busy !== null}
            onClick={() => void propose()}
          >
            {canDun ? t('dunning.propose') : t('dunning.proposeDenied')}
          </button>
        }
      />
      <p className="dunning-dim dunning-sub">
        <Link className="link-inline" to="/open-items">{t('dunning.toOpenItems')}</Link>
        <PageExplain of="dunningPurpose" />
      </p>

      {note !== null && (
        <div className="dunning-note" role="status">
          <p>{note}</p>
          {note === t('dunning.needsCreditorAddress') && (
            <Link className="link-inline" to="/setup">{t('dunning.toSetup')}</Link>
          )}
        </div>
      )}

      {/* Not beside the first load's own status; from then on the live region stays, so each message is heard. */}
      {(!loading || toast !== null) && <DecisionToast toast={toast} onDone={doneSaying} />}
      {failed && <ErrorBanner message={t('dunning.error.transport')} onRetry={() => void load()} />}

      {loading ? (
        <Skeleton rows={6} />
      ) : !settled ? null : history.length === 0 ? (
        <EmptyState
          title={t('dunning.empty.title')}
          hint={t('dunning.empty.hint')}
          action={{ label: t('dunning.propose'), onClick: () => void propose() }}
        />
      ) : (
        <>
          <div className="dunning-history">
            <div className="dunning-history-head">
              <h2>{t('dunning.history')}</h2>
              {savedViews.length > 0 && (
                <div className="dunning-filter">
                  <span>{t('dunning.savedView')}</span>
                  <Select
                    value={viewParam ?? ''}
                    onChange={(value) => {
                      const next = new URLSearchParams(params);
                      if (value === '') next.delete('view');
                      else next.set('view', value);
                      setParams(next, { replace: false });
                    }}
                    options={[
                      { value: '', label: t('dunning.allRuns') },
                      ...savedViews.map((view) => ({ value: view.id, label: view.name })),
                    ]}
                    ariaLabel={t('dunning.savedView')}
                  />
                </div>
              )}
            </div>
            <DataTable
              columns={historyColumns}
              rows={history}
              rowKey={(run) => run.runId}
              caption={t('dunning.historyCaption')}
              onRowClick={(run) => choose(run.runId === current?.runId ? null : run.runId)}
              rowLabel={(run) => t('dunning.rowOpen', { date: formatDate(run.runDate) })}
              isRowCurrent={(run) => run.runId === current?.runId}
            />
          </div>

          {/* A run the person proposed opens even when the saved view does not list it; say so, so the
              card under a list that lacks its row is not a puzzle (critic F3). */}
          {current !== null && !history.some((r) => r.runId === current.runId) && (
            <p className="dunning-dim" role="note">
              {t('dunning.outsideView')}
            </p>
          )}
          {current !== null && (
            <CurrentRun
              run={current}
              workspaceId={workspaceId}
              levels={config?.levels ?? []}
              onChanged={() => void load()}
              say={say}
              done={doneSaying}
              canDun={canDun}
              canSend={canSend}
              canPost={canPost}
              canCancel={canCancel}
              busy={busy}
              onIssue={() => void issue('issue')}
              onRecoverFee={() => void issue('recover-fee')}
              onSend={() => void send()}
              onDiscard={() => void discard()}
              refreezeSetting={config?.refreeze ?? 're-issue'}
              letterDateSetting={config?.letterDate ?? 'run_date'}
              onReverseFee={(reason, override) => void reverseFee(reason, override)}
              onDownload={(debtorId, debtorName) => void downloadLetter(debtorId, debtorName)}
              onMarkPosted={(debtorId, postedOn, reason) => markPosted(debtorId, postedOn, reason)}
            />
          )}
        </>
      )}

      {/* NOT gated on `settled`, and that is the repair rather than an oversight. `settled` is false
          for the whole of any refresh, so gating on it UNMOUNTED the policy form every time the
          surface reloaded, including the reload the save itself triggers: the panel disappeared, the
          `ConfigPanel` was rebuilt from scratch with fresh state, and the "Gespeichert." it had just
          set was destroyed a frame after it appeared. A person saving a policy saw the form flash
          and was told nothing at all. A form is not a read model; it does not get torn down because
          a background read is in flight. */}
      {config !== null && !failed && (
        /* The disclosure opens ITSELF exactly once, when an unconfigured policy first loads, and is
           the operator's from then on. Binding `open` straight to `config.configured` collapsed the
           panel the instant a save succeeded, folding the form away mid-task and taking its own
           "Gespeichert." confirmation down with it: the one moment the panel must stay put is the
           moment it stops being unconfigured. */
        <details
          className="dunning-config-panel panel"
          open={configOpen}
          onToggle={(event) => setConfigOpen(event.currentTarget.open)}
        >
          <summary>{t('dunning.config.title')}</summary>
          <ConfigPanel
            workspaceId={workspaceId}
            config={config}
            feeAccounts={feeAccounts}
            onSaved={() => void load()}
          />
        </details>
      )}
    </section>
  );
}

function creditWords(m: DunningCredit, t: ReturnType<typeof useT>): Record<string, string> {
  return {
    debtor: m.debtorName ?? t('dunning.unknownDebtor'),
    credit: formatMoney(m.creditMinor, m.currency),
    prepaid: formatMoney(m.prepaidMinor, m.currency),
    asked: formatMoney(m.askedMinor, m.currency),
  };
}

/** The Status kind per run status (K-22): proposed is a draft, issued under way, sent done. */
function runStatusKind(status: string): StatusKind {
  if (status === 'sent') return 'success';
  if (status === 'issued') return 'pending';
  return 'neutral';
}

/** The run status as the shared Status word: a glyph from the set plus the word, never colour alone. */
function StatusChip({ status }: { status: string }) {
  const t = useT();
  return <Status kind={runStatusKind(status)} label={t(`dunning.status.${status}`)} />;
}

type Translate = ReturnType<typeof useT>;

/** Why a run left an invoice out; a held earlier letter names its run and what to do with it. */
function leftWords(n: DunningNamed, t: Translate): string {
  if (n.why === 'accepted_not_booked') return t('dunning.left.accepted');
  if (n.letter === null) return t(n.why === 'earlier_letter_waits' ? 'dunning.left.letterWaits' : 'dunning.left.heldBack');
  if (n.letter.waitsFor === 'held_back') return t('dunning.left.letterHeldBack');
  return t(n.letter.feePaid ? 'dunning.left.letterFeePaid' : n.letter.feeShared ? 'dunning.left.letterFeeShared' : 'dunning.left.letterMoreTime', { date: formatDate(n.letter.runDate) });
}

/** What happens to a letter held for more time: a paid or shared reminder fee keeps the next send from taking it back. */
function heldWords(letter: DunningNamed['letter'] | undefined): string {
  if (letter?.feePaid === true) return 'dunning.letterHeldFeePaid';
  return letter?.feeShared === true ? 'dunning.letterHeldFeeShared' : 'dunning.letterHeldMoreTime';
}

/** One invoice on a held letter: the level that never left, and what to do with it. */
function waitingWords(n: DunningNamed, t: Translate): string {
  const who = { number: n.number ?? '', debtor: n.debtorName ?? t('dunning.unknownDebtor') };
  if (n.letter === null) return t('dunning.leftOutLine', { ...who, why: t('dunning.left.letterWaits') });
  return t('dunning.waitingLetter', { ...who, level: n.letter.level, why: leftWords(n, t) });
}

/** The i18n key suffix for a change cause: 'partially_paid' becomes the camelCase 'partiallyPaid'. */

function changeKey(reason: DunningItemChange): string {
  return reason.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
}

/**
 * The per-invoice warning in the review table: a settled, partially paid, cancelled or credited
 * invoice named on a frozen letter, marked by cause. A glyph PLUS text (never colour alone,
 * DESIGN.md), so a grayscale printout reads the same.
 */
function ChangeBadge({ reason }: { reason: DunningItemChange }) {
  const t = useT();
  return (
    <span className="dunning-changed" role="note">
      <Status kind="warn" label={t('dunning.changedBadge', { reason: t(`dunning.changed.${changeKey(reason)}`) })} />
    </span>
  );
}

/** The escalation level as a numbered chip with an accessible name, never colour alone. */
function LevelChip({ level }: { level: number }) {
  const t = useT();
  return (
    <span className="dunning-level" aria-label={t(`dunning.level${Math.min(Math.max(level, 1), 3)}`)}>
      {level}
    </span>
  );
}

/** The newest run: its review table and the two commitments. */
function CurrentRun({
  run,
  workspaceId,
  levels,
  onChanged,
  say,
  done,
  canDun,
  canSend,
  canPost,
  canCancel,
  busy,
  onIssue,
  onRecoverFee,
  onSend,
  onDiscard,
  onReverseFee,
  onDownload,
  onMarkPosted,
  refreezeSetting,
  letterDateSetting,
}: {
  run: DunningRunView;
  workspaceId: string;
  /** The policy's levels: the usual fee of a reminder. */
  levels: readonly DunningLevelConfig[];
  /** US-A15.33: a reminder of this run was changed; read it again. */
  onChanged: () => void;
  /** The page's message with its way back. */
  say: (toast: Omit<ToastState, 'id'>) => void;
  done: () => void;
  canDun: boolean;
  canSend: boolean;
  canPost: boolean;
  canCancel: boolean;
  busy: string | null;
  onIssue: () => void;
  onRecoverFee: () => void;
  onSend: () => void;
  onDiscard: () => void;
  onReverseFee: (reason: string | undefined, override: DunningRefreezeOverride | null) => void;
  onDownload: (debtorId: string, debtorName: string | null) => void;
  /**
   * D254 item 5: mark one debtor's letter as sent by post on `postedOn` (ISO), with the reason owner answer C asks for
   * when an invoice in it changed since issue. Resolves to the changes the engine refused it for, else null.
   */
  onMarkPosted: (debtorId: string, postedOn: string, reason?: string) => Promise<PostingChange[] | null>;
  /** D174: the workspace settings in force, so the dialog says what happens and can deviate once. */
  refreezeSetting: DunningRefreezeMode;
  letterDateSetting: DunningLetterDate;
}) {
  const t = useT();
  // The card opens under the list by the person's act; bring it into view when a DIFFERENT run opens
  // (not on the re-read after an issue or a send, which keeps the run and must not move the page).
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    cardRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [run.runId]);
  const issued = run.status !== 'proposed';
  // D161.3: the discard asks first, in a dialog that names what it does (the engine's own sentence).
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  // D169: the fee's undo asks first too. D204: no reason; an optional note only when the workspace asks.
  const askReason = useAskReason();
  const [confirmingReverse, setConfirmingReverse] = useState(false);
  const [reverseReason, setReverseReason] = useState('');
  // D174: deviate from the settings for this run only (audited by the engine; D204: no reason needed).
  const [overriding, setOverriding] = useState(false);
  const [overrideRefreeze, setOverrideRefreeze] = useState<DunningRefreezeMode>(refreezeSetting);
  const [overrideLetterDate, setOverrideLetterDate] = useState<DunningLetterDate>(letterDateSetting);
  const [overrideReason, setOverrideReason] = useState('');
  const effectiveRefreeze = overriding ? overrideRefreeze : refreezeSetting;
  // D254 item 5: the letter being marked as sent by post, and the day it went out (today by default).
  const [posting, setPosting] = useState<{ debtorId: string; debtorName: string | null; letterDate: string } | null>(null);
  const [postedOn, setPostedOn] = useState<string | null>(null);
  // Owner answer C: the invoices the engine named as changed since issue, and the person's reason to record it anyway.
  const [postChanges, setPostChanges] = useState<PostingChange[] | null>(null);
  const [postReason, setPostReason] = useState('');
  // The book's zone seam (re-cut): today is read from the one seam at render, never from the config's own copy.
  const today = bookToday();
  const closePosting = () => {
    setPosting(null);
    setPostChanges(null);
    setPostReason('');
  };
  const numberOf = (documentId: string): string => run.items.find((i) => i.documentId === documentId)?.number ?? documentId;
  // Offered on an issued or sent run whose fee entry stands, to someone who may operate dunning AND
  // post (the engine asserts both). A settled fee is the engine's refusal, said in words on the note.
  const mayReverseFee = issued && run.feeEntryId !== null && run.feeReversalEntryId === null && canDun && canPost && canCancel;
  // A run whose items carry a fee that is not yet on the ledger BOOKS when issued (or recovered),
  // so issuing it needs `post` as well as `dun`: the engine asserts exactly this, and the courtesy
  // gate says it before the click (critic N2).
  const willBook = run.items.some((i) => i.feeMinor > 0 && !i.feeBooked);
  const mayIssue = canDun && (!willBook || canPost);
  const issueDeniedLabel = !canDun ? t('dunning.issueDenied') : t('dunning.issueDeniedPost');

  // C4: the governed write this run is about to commit, if any. A proposed run issues; an issued run
  // sends; a sent run has nothing pending, so it names no verb. Both governed verbs carry the `dun`
  // dial capability, so the ConsequenceLine renders the SAME sentence an approver reads when clearing
  // an agent's proposal of the same write (the engine's one catalogue, D156). It renders nothing for a verb
  // with no dial capability, so a future ungoverned write would simply show no line.
  const pendingVerb =
    run.status === 'proposed' ? 'issue_dunning_run' : run.status === 'issued' ? 'send_dunning_run' : null;

  // The review columns for the shared DataTable. Text left, the money and count columns numeric and
  // right-aligned with tabular figures. Every cell is the engine's figure, rendered verbatim; the one
  // sum is the fees beside the title, per currency.
  // An invoice left out because of a held letter is named once, with that letter.
  const waiting = run.status === 'proposed' ? run.waitingLetters : [];
  const beside = run.notReminded.filter((n) => !waiting.some((w) => w.documentId === n.documentId));
  // US-A15.33, the owner's pick «In der Tabelle»: while the run is a proposal, a reminder is changed where it stands.
  const changes = useRunChanges({ workspaceId, run, levels, enabled: !issued && canDun && busy === null, onChanged, say, done });
  // The head names the currency when all rows share it; else each figure says its own.
  const plain = (item: ReviewRow) => <SignedAmount minor={issued ? item.demandedFeeMinor : item.feeMinor} currency={item.currency} plus={false} spaced />;
  // Beside the title (the owner's pick of 25.12.2026): the fees of the run's reminders as the column «Gebühr» shows
  // them, in Rappen, one sum per currency and never across two. A row left out keeps its currency and counts nothing.
  const feeSums = new Map<string, number>();
  for (const item of changes.rows) {
    if (item.bare !== true) feeSums.set(item.currency, (feeSums.get(item.currency) ?? 0) + (item.out === true ? 0 : issued ? item.demandedFeeMinor : item.feeMinor));
  }
  const reviewColumns: TableColumn<ReviewRow>[] = [
    // A debtor or an invoice without a name or number reads as such, never as its raw id (K-38).
    { key: 'debtor', sortOnly: true, name: true, header: t('dunning.change.column.customer'), value: (item) => item.debtorName ?? t('dunning.unknownDebtor'), render: (item) => (item.out === true ? <span className="dunning-out-name">{item.debtorName ?? t('dunning.unknownDebtor')}</span> : (item.debtorName ?? t('dunning.unknownDebtor'))) },
    {
      key: 'invoice',
      sortOnly: true,
      header: t('dunning.column.invoice'),
      value: (item) => item.number,
      // K-31: a named invoice that took a payment, was cancelled or credited SINCE issue carries a
      // visible warning right here, so the operator sees it before mailing or downloading the letter.
      // Never a settled invoice silently shown as chased.
      render: (item) => (
        <>
          {item.number ?? t('dunning.unnumbered')}
          {item.changeSinceIssue !== null && <ChangeBadge reason={item.changeSinceIssue} />}
        </>
      ),
    },
    { key: 'dueDate', sortOnly: true, header: t('dunning.column.dueDate'), kind: 'date', value: (item) => item.dueDate },
    { key: 'daysOverdue', sortOnly: true, header: t('dunning.change.column.days'), kind: 'number', value: (item) => (item.bare === true ? null : item.daysOverdue) },
    { key: 'level', header: t('dunning.column.level'), value: (item) => (item.out === true ? t('dunning.change.outWord') : t('dunning.change.level', { level: item.level })), render: (item) => (item.out === true ? <span className="dunning-out">{t('dunning.change.outWord')}</span> : t('dunning.change.level', { level: item.level })) },
    {
      key: 'fee',
      sortOnly: true,
      header: t('dunning.column.fee'),
      kind: 'amount',
      value: (item) => (item.out === true ? null : { minor: issued ? item.demandedFeeMinor : item.feeMinor, currency: item.currency }),
      // Critic N6: on an ISSUED run this column is the FROZEN DEMAND, never the policy's fee. The two
      // part company exactly when a period lock defers the booking: the letter then asks for no
      // Mahngebühr at all, and `feeMinor` here would print a franc amount the debtor's copy never
      // mentions. A bare figure would be just as wrong in the other direction, so the cell says the fee was
      // not demanded, which stays true after the C8 recovery books it.
      render: (item) =>
        item.out === true
          ? null
          : (changes.fee(item) ?? (issued && item.demandedFeeMinor === 0 && item.feeMinor > 0 ? <span className="dunning-dim">{t('dunning.feeNotDemanded')}</span> : plain(item))),
    },
    ...(changes.hasText ? [{ key: 'text', sortOnly: true, header: t('dunning.change.text.column'), value: (item: ReviewRow) => (item.out !== true && changes.hasOwn(item) ? t('dunning.change.text.own') : null), render: changes.text }] : []),
    {
      key: 'interest',
      sortOnly: true,
      header: t('dunning.column.interest'),
      kind: 'amount',
      value: (item) => (item.interestMinor !== null && item.interestMinor > 0 ? { minor: item.interestMinor, currency: item.currency } : null),
    },
    { key: 'open', sortOnly: true, header: t('dunning.column.open'), kind: 'amount', value: (item) => (item.bare === true ? null : { minor: item.overdueMinor, currency: item.currency }) },
    ...(changes.menu === null ? [] : [{ key: 'more', header: '', control: true, align: 'end' as const, render: changes.menu }]),
  ];
  // The run is issued whole, whatever «Stufe» is filtered to (the only funnel): each act says how many hidden rows IT takes: the issue all, the fee the ones it books,
  // «Versenden» the letters that have not left and are neither taken back, held for a change nor still on the wire.
  const review = useTableList<ReviewRow>({ id: 'dunning-review', name: t('dunning.reviewCaption'), columns: reviewColumns, rows: changes.rows, rowKey: (item) => item.documentId, loads: 'all' });
  const listed = new Set(review.rows.map((item) => item.documentId));
  const letterOf = new Map(run.debtors.map((group) => [group.debtorId, group]));
  const onTheWire = new Set(run.items.filter((item) => item.sentAt === null && item.sendError === 'dispatching').map((item) => item.debtorId));
  const takes = {
    issue: () => true,
    recoverFee: (item: ReviewRow) => item.feeMinor > 0 && !item.feeBooked && (letterOf.get(item.debtorId)?.takenBackOn ?? null) === null,
    send: (item: ReviewRow) => {
      const letter = letterOf.get(item.debtorId);
      return item.sentAt === null && (letter?.takenBackOn ?? null) === null && letter?.changedSinceIssue !== true && !onTheWire.has(item.debtorId);
    },
  };
  const actWords = (key: keyof typeof takes) => {
    const hidden = run.items.filter((item) => !listed.has(item.documentId) && takes[key](item)).length;
    return hidden === 0 ? t(`dunning.${key}`) : t(`dunning.${key}Hidden`, { count: hidden });
  };
  const stacked = usePhoneRows() && review.rows.length > 0;
  /** The same cells as the table's, by the key of their column. */
  const cellOf = (key: string, item: ReviewRow) => reviewColumns.find((c) => c.key === key)?.render?.(item) ?? null;

  return (
    <div ref={cardRef} className="dunning-current panel" data-testid="dunning-current">
      <div className="dunning-current-head">
        <div>
          <div className="dunning-current-title">
            <h2>
              {t('dunning.currentRun', { date: formatDate(run.runDate) })} <StatusChip status={run.status} />
            </h2>
            {feeSums.size > 0 && (
              <span className="dunning-fees t-num">{t('dunning.fees', { amount: [...feeSums].map(([currency, minor]) => formatMoney(minor, currency)).join(' · ') })}</span>
            )}
          </div>
          {run.feeSkippedReason === 'period_locked' && (
            <p className="dunning-dim" role="note">
              {t('dunning.feeSkippedLockedPeriod')}
            </p>
          )}
          {run.feeReversalEntryId !== null && (
            <p className="dunning-dim" role="note">
              {t('dunning.feeReversed')}
            </p>
          )}
          {/* C3: who proposed this run and when, from the run's own header (`created_by`/`created_at`).
              Rendered only when the read model carries a timestamp, so a legacy row fabricates nothing. */}
          {run.createdAt !== null && (
            <Provenance origin="human" actor={run.createdBy} timestamp={run.createdAt} />
          )}
        </div>
        <div className="dunning-current-actions">
          {/* The money tint only when this issue BOOKS (a fee not yet on the ledger, `willBook`, the
              same fact the engine's `post` assert keys on). A run with no fee to book issues letters
              and posts nothing, so it is secondary: the header's "Mahnlauf vorschlagen" is the one
              primary (K-08, the accent guard's per-button contract). */}
          {run.status === 'proposed' && (
            <button
              type="button"
              className={willBook ? 'btn btn--accent' : 'btn btn--secondary'}
              data-money-commit={willBook ? 'issue_dunning_run' : undefined}
              disabled={!mayIssue || busy !== null}
              onClick={onIssue}
            >
              {mayIssue ? actWords('issue') : issueDeniedLabel}
            </button>
          )}
          {/* C8: a period-skipped fee is recoverable in place: the same issue verb books it once
              the period allows, and the control lives on the run whose note explains it. It is a
              DIFFERENT QUESTION from the issue, though, and it carries its own idempotency key:
              under the issue's key the engine replayed the memoised issue and booked nothing. */}
          {issued && run.feeSkippedReason === 'period_locked' && (
            <button
              type="button"
              className="btn btn--accent"
              data-money-commit="issue_dunning_run"
              disabled={!(canDun && canPost) || busy !== null}
              onClick={onRecoverFee}
            >
              {canDun && canPost ? actWords('recoverFee') : issueDeniedLabel}
            </button>
          )}
          {run.status === 'issued' && (
            <button
              type="button"
              className="btn btn--secondary"
              disabled={!(canDun && canSend) || busy !== null}
              onClick={onSend}
            >
              {canDun && canSend ? actWords('send') : t('dunning.sendDenied')}
            </button>
          )}
          {/* D161.3, D154: a destructive act lives under Mehr, never as a bare button beside Ausstellen.
              Only a proposed run can be discarded, and only by someone who may operate dunning. */}
          {run.status === 'proposed' && canDun && (
            <OverflowMenu
              label={t('dunning.moreActions')}
              disabled={busy !== null}
              items={[{ key: 'discard', label: t('dunning.discard'), danger: true, onSelect: () => setConfirmingDiscard(true) }]}
            />
          )}
          {/* D169: the fee's undo, destructive, under Mehr and behind its confirm (the discard shape).
              Stornieren is destructive, so it stays under Mehr (brand/DESIGN.md, Icon vocabulary). */}
          {mayReverseFee && (
            <OverflowMenu
              label={t('dunning.moreActions')}
              disabled={busy !== null}
              items={[{
                key: 'reverse-fee',
                label: t('dunning.reverseFee'),
                danger: true,
                onSelect: () => {
                  setReverseReason('');
                  setConfirmingReverse(true);
                },
              }]}
            />
          )}
        </div>
      </div>

      {/* D254 item 5: the letter went out by post. The act is final (an append-only record), so it asks for the
          day first and names its consequence, the engine's own sentence. */}
      <Modal
        open={posting !== null}
        onClose={closePosting}
        title={t('dunning.markPosted')}
        closeLabel={t('dunning.postedCancel')}
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={closePosting}>
              {t('dunning.postedCancel')}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={
                busy !== null ||
                postedOn === null ||
                posting === null ||
                postedOn > today ||
                postedOn < run.runDate ||
                (postChanges !== null && postReason.trim() === '')
              }
              onClick={() => {
                if (posting === null || postedOn === null) return;
                const target = posting;
                const reason = postChanges !== null ? postReason.trim() : undefined;
                void onMarkPosted(target.debtorId, postedOn, reason).then((changed) => {
                  if (changed === null) {
                    closePosting();
                    return;
                  }
                  // Refused: keep the dialog, name what changed and ask for the reason.
                  setPostChanges(changed);
                });
              }}
            >
              {t('dunning.postedConfirm')}
            </button>
          </>
        }
      >
        {posting !== null && (
          <div className="form-stack">
            <Field label={t('dunning.postedOn')}>
              <DateField
                draft
                value={postedOn}
                onChange={setPostedOn}
                ariaLabel={t('dunning.postedOn')}
                // D254 owner's answer 2 after the landing: the earliest day is the original letter's (the run date), so
                // a letter mailed before a fee reversal re-dated it can be recorded, with the reason the engine asks.
                min={run.runDate}
                max={today}
                invalid={postedOn !== null && (postedOn > today || postedOn < run.runDate)}
              />
            </Field>
            {postChanges !== null && (
              <>
                <div role="alert">
                  {/* D254 owner's answer 2 after the landing: a letter re-issued without the fee after the chosen day
                      says so on its own line; the invoice changes keep theirs. */}
                  {postChanges.some((c) => c.reason === 'letter_refrozen') && <Status kind="warn" label={t('dunning.postedRefrozen')} />}
                  {(postChanges.length === 0 || postChanges.some((c) => c.reason !== 'letter_refrozen')) && (
                    <Status
                      kind="warn"
                      label={
                        // D254 critic r3: a refusal whose entries could not be read still says what happened.
                        postChanges.length === 0
                          ? t('dunning.postedChangedUnnamed')
                          : t('dunning.postedChanged', {
                              changes: postChanges
                                .filter((c) => c.reason !== 'letter_refrozen')
                                .map((c) => `${numberOf(c.documentId)} ${t(`dunning.changed.${changeKey(c.reason)}`)}`)
                                .join(', '),
                            })
                      }
                    />
                  )}
                </div>
                <Field label={t('dunning.postedReason')}>
                  <input className="field" value={postReason} onChange={(e) => setPostReason(e.target.value)} />
                </Field>
              </>
            )}
            <ConsequenceLine verb="mark_dunning_letter_posted" />
          </div>
        )}
      </Modal>

      <Modal
        open={confirmingDiscard}
        role={ALERT_DIALOG}
        onClose={() => setConfirmingDiscard(false)}
        title={t('dunning.discardTitle')}
        closeLabel={t('dunning.discardClose')}
        footer={
          <button
            type="button"
            className="btn btn--danger"
            onClick={() => {
              setConfirmingDiscard(false);
              onDiscard();
            }}
          >
            {t('dunning.discard')}
          </button>
        }
      >
        <ConsequenceLine verb="discard_dunning_run" />
      </Modal>

      <Modal
        open={confirmingReverse}
        role={ALERT_DIALOG}
        onClose={() => setConfirmingReverse(false)}
        title={t('dunning.reverseFeeTitle')}
        closeLabel={t('dunning.reverseFeeCancel')}
        describedById="dunning-reverse-fee-body"
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setConfirmingReverse(false)}>
              {t('dunning.reverseFeeCancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger"
              onClick={() => {
                setConfirmingReverse(false);
                const why = optionalReason(overrideReason);
                onReverseFee(
                  optionalReason(reverseReason),
                  overriding
                    ? { refreeze: overrideRefreeze, letterDate: overrideLetterDate, ...(why === undefined ? {} : { overrideReason: why }) }
                    : null,
                );
              }}
            >
              {t('dunning.reverseFeeConfirm')}
            </button>
          </>
        }
      >
        <div id="dunning-reverse-fee-body">
          <p>{t('dunning.reverseFeeBody')}</p>
          {/* D174: what happens to an unsent letter follows the setting (or this run's override). */}
          <p>{effectiveRefreeze === 'hold' ? t('dunning.reverseFeeUnsentHold') : t('dunning.reverseFeeUnsentReissue')}</p>
          <ConsequenceLine verb="dunning_fee_reverse" />
          <div className="form-stack">
          {askReason && (
            <Field label={t('dunning.reverseFeeReason')}>
              <input className="field" value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} />
            </Field>
          )}
          <label className="dunning-reverse-reason">
            <input type="checkbox" checked={overriding} onChange={(e) => setOverriding(e.target.checked)} />{' '}
            <span>{t('dunning.overrideToggle')}</span>
          </label>
          {overriding && (
            <>
              <Field label={t('dunning.overrideRefreeze')}>
                <Select
                  ariaLabel={t('dunning.overrideRefreeze')}
                  value={overrideRefreeze}
                  onChange={(value) => setOverrideRefreeze(value === 'hold' ? 'hold' : 're-issue')}
                  options={[
                    { value: 're-issue', label: t('dunning.refreeze.reissue') },
                    { value: 'hold', label: t('dunning.refreeze.hold') },
                  ]}
                />
              </Field>
              <Field label={t('dunning.overrideLetterDate')}>
                <Select
                  ariaLabel={t('dunning.overrideLetterDate')}
                  value={overrideLetterDate}
                  onChange={(value) => setOverrideLetterDate(value === 'today' ? 'today' : 'run_date')}
                  options={[
                    { value: 'run_date', label: t('dunning.letterDate.runDate') },
                    { value: 'today', label: t('dunning.letterDate.today') },
                  ]}
                />
              </Field>
              {askReason && (
                <Field label={t('dunning.overrideReason')}>
                  <input className="field" value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} />
                </Field>
              )}
            </>
          )}
          </div>
        </div>
      </Modal>

      {/* US-A15.20: a customer who still has money or a credit note with us, before a reminder goes out; and the
          ones the run left out because it covers everything. One line per customer and currency, never per invoice. */}
      {run.credits.length + run.leftOut.length > 0 && (
        <ul className="dunning-letters" aria-label={t('dunning.creditCaption')}>
          {run.credits.map((m) => (
            <li key={`${m.debtorId}-${m.currency}`}>
              <Status kind="warn" label={t(m.prepaidMinor === 0 ? 'dunning.credit' : m.creditMinor === 0 ? 'dunning.creditPrepaid' : 'dunning.creditBoth', creditWords(m, t))} />
            </li>
          ))}
          {run.leftOut.map((m) => (
            <li key={`out-${m.debtorId}-${m.currency}`}>
              <Status kind="neutral" label={t('dunning.creditLeftOut', creditWords(m, t))} />
            </li>
          ))}
        </ul>
      )}

      {/* D344: what the run leaves out, and the held letters beside it. On an issued run the line of the letter says it. */}
      {beside.length + waiting.length > 0 && (
        <ul className="dunning-letters" aria-label={t('dunning.besideCaption')}>
          {beside.map((n) => (
            <li key={`left-${n.documentId}`}>
              <Status kind="neutral" label={t('dunning.leftOutLine', { number: n.number ?? '', debtor: n.debtorName ?? t('dunning.unknownDebtor'), why: leftWords(n, t) })} />
            </li>
          ))}
          {waiting.map((n) => (
            <li key={`waits-${n.documentId}`}>
              <Status kind="warn" label={waitingWords(n, t)} />
            </li>
          ))}
        </ul>
      )}

      {/* C4: the consequence sentence for the write the commit button will make, the same one an
          approver reads for an agent's proposal of it. Quiet by law (the ConsequenceLine's own
          styling), placed where the operator decides. */}
      {pendingVerb !== null && <ConsequenceLine verb={pendingVerb} />}

      {/* A phone's rows have no head: a filter that stands is shown, with its way back. */}
      {stacked && review.view.activeCount > 0 && <HeaderStrip view={review.view} />}
      {stacked ? (
        <StackedRows
          label={t('dunning.reviewCaption')}
          rows={review.rows.map((item) => ({
            key: item.documentId,
            name: cellOf('debtor', item),
            end: changes.menu?.(item),
            values: [
              { key: 'invoice', value: cellOf('invoice', item) },
              { key: 'days', word: t('dunning.change.column.days'), value: item.bare === true ? null : item.daysOverdue },
              { key: 'level', value: cellOf('level', item) },
              { key: 'fee', word: `${t('dunning.column.fee')} ${item.currency}`, value: item.out === true ? null : <HeadCurrency.Provider value={item.currency}>{cellOf('fee', item)}</HeadCurrency.Provider> },
              { key: 'text', word: t('dunning.change.text.column'), value: cellOf('text', item) },
              { key: 'interest', word: t('dunning.column.interest'), value: item.interestMinor !== null && item.interestMinor > 0 ? formatMoney(item.interestMinor, item.currency) : null },
              { key: 'open', strong: true, value: item.bare === true ? null : formatMoney(item.overdueMinor, item.currency) },
            ],
          }))}
        />
      ) : (
        <DataTable
          list={review}
          tools={false}
          rowClassName={(item) => (item.out === true ? 'dunning-row--out' : undefined)}
          caption={t('dunning.reviewCaption')}
        />
      )}

      {issued && (
        <ul className="dunning-letters">
          {run.debtors.map((group) => (
            <li key={group.debtorId}>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => onDownload(group.debtorId, group.debtorName)}
              >
                {t('dunning.downloadLetter', { debtor: group.debtorName ?? t('dunning.unknownDebtor') })}
              </button>
              {/* D254 item 5: a letter the person mailed is marked as sent by post. Offered while the letter has
                  not left, an email whose outcome is unknown included (owner answer A), to someone who may operate
                  dunning and send. */}
              {!group.sent && group.takenBackOn === null && canDun && canSend && (
                <IconButton
                  icon="flag"
                  small
                  name={t('dunning.markPosted')}
                  context={t('dunning.markPostedContext', { debtor: group.debtorName ?? t('dunning.unknownDebtor') })}
                  disabled={busy !== null}
                  onClick={() => {
                    setPostedOn(bookToday());
                    setPostChanges(null);
                    setPostReason('');
                    setPosting({ debtorId: group.debtorId, debtorName: group.debtorName, letterDate: group.letterDate ?? run.runDate });
                  }}
                />
              )}
              {group.sent && group.postedOn !== null && (
                <span className="dunning-dim"> {t('dunning.letterPosted', { date: formatDate(group.postedOn) })}</span>
              )}
              {/* D254 owner answer A: a letter posted and then also emailed names both. */}
              {group.postedOn !== null && group.emailedOn !== null && (
                <span className="dunning-dim"> {t('dunning.letterEmailed', { date: formatDate(group.emailedOn) })}</span>
              )}
              {/* D254 critic r3: posted while its email was on the wire, and that email never settled. */}
              {group.postedOn !== null && group.emailedOn === null && group.emailUnsettled && (
                <span className="dunning-dim"> {t('dunning.letterEmailUnsettled')}</span>
              )}
              {group.sent && group.postedOn === null && <span className="dunning-dim"> {t('dunning.letterSent')}</span>}
              {group.sendError !== null && group.sendError === 'no_email' && (
                <span className="dunning-dim"> {t('dunning.noEmail')}</span>
              )}
              {/* D174: the fee was reversed before this letter left, so it was re-issued without it. */}
              {group.reissuedWithoutFee && (
                <span className="dunning-dim" role="note"> {t('dunning.letterReissuedWithoutFee')}</span>
              )}
              {/* D174 (Q9): a letter re-issued under the `today` setting carries its own date. */}
              {group.letterDate !== null && group.letterDate !== run.runDate && (
                <span className="dunning-dim"> {t('dunning.letterDated', { date: formatDate(group.letterDate) })}</span>
              )}
              {/* D233 (US-A15.8): the payment deadline this letter names. */}
              {group.payByDate !== null && (
                <span className="dunning-dim"> {t('dunning.payBy', { date: formatDate(group.payByDate) })}</span>
              )}
              {/* D233 (US-A15.7): an issued letter's addresses and account are frozen at issue, or (issued
                  before P2) read today's data. */}
              {run.status !== 'proposed' && (
                <span className="dunning-dim">
                  {' '}
                  {t(group.partiesWithheld ? 'dunning.partiesWithheld' : group.partiesFrozen ? 'dunning.partiesFrozen' : 'dunning.partiesLive')}
                </span>
              )}
              {/* K-31 f1: a letter naming an invoice changed since issue is HELD. The operator is
                  warned by name and cause here, BEFORE they manually mail or download it: the frozen
                  demand no longer matches what the debtor owes (D73 keeps the letter as evidence). */}
              {group.takenBackOn !== null && <span className="dunning-dim"> {t('dunning.letterTakenBack', { date: formatDate(group.takenBackOn) })}</span>}
              {group.takenBackOn === null && group.changedSinceIssue && group.changeReason !== null && (
                <span className="dunning-changed" role="note">
                  <Status
                    kind="warn"
                    label={
                      group.changeReason === 'more_time'
                        ? t(heldWords(run.waitingLetters.find((w) => w.debtorId === group.debtorId)?.letter))
                        : t('dunning.changedLetterHeld', { reason: t(`dunning.changed.${changeKey(group.changeReason)}`) })
                    }
                  />
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
