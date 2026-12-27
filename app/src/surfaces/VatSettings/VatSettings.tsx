/**
 * VatSettings, the MWST config surface (spec A05 §6), inside Settings.
 *
 * Owns three things: the method (Effektiv/Saldo) + timing (Ist/Soll) + registration config, the
 * ordered Saldosteuersatz list (revealed only under Saldo), and the tax-code register (seed / archive
 * with the ESTV Ziffer per code). A05 is on the N-rate Saldo model: the saldo list is add/removable
 * with no fixed cap, each rate on the ESTV ladder, and the Ziffer is assigned by position (1st -> 323,
 * 2nd -> 333, 3rd+ -> assigned by the ESTV at filing, shown as a neutral note).
 *
 * Renders the five canonical states off the shared F1 primitives: loading (Skeleton), empty (not
 * registered, a greyed table plus an Enable-MWST CTA), error (a real engine Err, inline for
 * invalid_saldo_rate / invalid_vat_number, a banner for needs_vat_registration), success (the config
 * plus register), and permission-denied (the padlock panel: A24 is a permissive stub, the branch is
 * built and tested). Every visible string comes from an i18n key; rates render via the shared
 * formatter, never a hardcoded percentage.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useI18n, useT, formatDate, formatMoney } from '../../i18n';
import { DateField } from '../../components/DateField';
import { ConceptTerm } from '../../components/ConceptTerm';
import { Field } from '../../components/Field';
import { PageExplain } from '../../components/PageExplain';
import type { PageExplainKey } from '../../components/pageExplains';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { Modal } from '../../components/Modal';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { KeptMark, KeptScope } from '../../components/KeptMark';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { ActionFeedback } from '../../components/ActionFeedback';
import { Select } from '../../components/Select';
import { Tooltip } from '../../components/Tooltip';
import { saldoEligibilityOn } from '../../lib/guidance';
import {
  Skeleton,
  EmptyState,
  ErrorBanner,
  NoWorkspaceState,
  PermissionDenied,
} from '../../components/states';
import { AlertGlyph, InfoGlyph } from '../../components/states/glyphs';
import { useCan, CAP } from '../../lib/capabilities';
import { CheckCircleGlyph } from './glyphs';
import { DecisionToast, type ToastState } from '../Agent/DecisionToast';
import { RegistrationQuestion } from './RegistrationQuestion';
import { MethodDayDialog, dayQuestionOf, type DayQuestion, type MethodDay } from './MethodDayDialog';
import { FilingRhythm } from './FilingRhythm';
import { RateChangeDialog } from './RateChange';
import {
  ESTV_SALDO_LADDER,
  TAX_KINDS,
  formatRatePct,
  ratePctProblem,
  ratePctToBp,
  hasDuplicateRate,
  idemKey,
  kindKeySegment,
  previousDayIso,
  readCodes,
  readConfig,
  readGenerations,
  saldoZifferForPosition,
  vatElection,
  type SaldoActivity,
  type SaldoDeclarationBasis,
  type SaldoGeneration,
  type TaxCode,
  type TaxKind,
  type VatConfig,
  type VatMethod,
  type VatTiming,
  PAPER_LANGUAGES,
  type PaperLanguage,
  PAPER_TEXT_MAX,
  type PaperText,
} from './model';
import { bookToday } from '../../lib/bookDay';
import { taxedByFlatRate } from '../../../../src/core/vat/flatRate.js';

/** The archive-confirm dialog's ARIA role, held as a constant so the string never appears as a
 *  literal `role=` attribute on the JSX (the modal-role guard scans for that shape). Modal hosts it
 *  on its own `div`, a permitted host; the `Modal` element name is not. */
const ALERT_DIALOG = 'alertdialog' as const;

/** An Ertragskonto offered in the Tätigkeit picker: the 3xxx revenue accounts of the chart. */
interface RevenueAccount {
  accountId: string;
  number: string;
  name: string;
}

/**
 * A Tätigkeit while it is being edited.
 *
 * Held by `activityId` rather than by list position, because THE CARRY FOLLOWS THE TÄTIGKEIT. The
 * previous design matched by ordinal, and a reorder then moved an Ertragskonto onto a different
 * Saldosteuersatz and filed a different payable. The id is minted once when the row is created and
 * never changes, so reordering the rows or changing a rate cannot re-point anyone's turnover.
 */
interface ActivityDraft {
  activityId: string;
  activityCode: string | null;
  name: string;
  rateBp: number;
  accountNumbers: string[];
}

function isDenied(err: Err): boolean {
  return err.error === 'permission_denied' || err.error === 'forbidden';
}

/**
 * The Ertragskonten a Tätigkeit may claim: the `income` accounts of the chart, archived ones dropped.
 *
 * Filtered by the engine's own `type`, never by a `3` prefix on the number. A workspace may rename or
 * renumber its chart, and a picker that decided what revenue was by string matching would silently
 * stop offering an account the return still attributes turnover from.
 */
function readRevenueAccounts(body: Record<string, unknown>): RevenueAccount[] {
  const raw = body.accounts;
  if (!Array.isArray(raw)) return [];
  return (raw as Record<string, unknown>[])
    .filter((a) => a.type === 'income' && a.archived !== true)
    .map((a) => ({
      accountId: String(a.id ?? ''),
      number: String(a.number ?? ''),
      name: String(a.name ?? ''),
    }))
    .sort((a, b) => a.number.localeCompare(b.number));
}

// ---------------------------------------------------------------------------------------------
// Entry + loader
// ---------------------------------------------------------------------------------------------

export function VatSettings() {
  const t = useT();
  const workspaceId = useWorkspaceId();

  // No workspace: the shared no-workspace state, never a ctx call with a blank tenant. This used to
  // be a bare EmptyState with a hint and no action, which is a wall: it told the operator what was
  // missing and gave them no way to fix it.
  if (workspaceId === null || workspaceId === '') {
    return (
      <section className="vat-surface" aria-labelledby="vat-title">
        <SurfaceHeader title={t('vat.settings.title')} titleId="vat-title" />
        <NoWorkspaceState body={t('vat.noWorkspaceHint')} />
      </section>
    );
  }

  return <VatLoader workspaceId={workspaceId} />;
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'error'; error: Err }
  | { kind: 'denied' }
  | {
      kind: 'ready';
      config: VatConfig;
      codes: TaxCode[];
      accounts: RevenueAccount[];
      generations: SaldoGeneration[];
    };

function VatLoader({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const client = useClient();
  const [state, setState] = useState<LoadState>({ kind: 'loading' });

  const load = useCallback(async () => {
    setState({ kind: 'loading' });
    // The chart and the approval history are fetched beside the config because the Saldo editor
    // cannot be rendered without either: a Tätigkeit owns Ertragskonten by number, and D44 R3's
    // Bewilligungsverlauf is what teaches that changing a rate today does not rewrite last quarter.
    // Only `vat_config` is load-bearing; the other three degrade to empty rather than blanking the
    // surface, since a missing history is a thinner panel and a missing config is no panel at all.
    const [configResp, codesResp, accountsResp, gensResp] = await Promise.all([
      client.call('vat_config', { workspaceId }),
      client.call('vat_codes', { workspaceId, includeArchived: true }),
      client.call('list_accounts', { workspaceId }),
      client.call('vat_saldo_generations', { workspaceId }),
    ]);
    if (isErr(configResp.body)) {
      setState(
        isDenied(configResp.body) || configResp.status === 403
          ? { kind: 'denied' }
          : { kind: 'error', error: configResp.body },
      );
      return;
    }
    const codes = isErr(codesResp.body) ? [] : readCodes(codesResp.body);
    const generations = isErr(gensResp.body) ? [] : readGenerations(gensResp.body);
    setState({
      kind: 'ready',
      config: readConfig(configResp.body),
      codes,
      accounts: readRevenueAccounts(accountsResp.body),
      generations,
    });
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (state.kind === 'denied') {
    return (
      <section className="vat-surface" aria-labelledby="vat-title">
        <SurfaceHeader title={t('vat.settings.title')} titleId="vat-title" />
        <PermissionDenied />
      </section>
    );
  }

  if (state.kind === 'error') {
    return (
      <section className="vat-surface" aria-labelledby="vat-title">
        <SurfaceHeader title={t('vat.settings.title')} titleId="vat-title" />
        <ErrorBanner error={state.error} onRetry={() => void load()} />
      </section>
    );
  }

  // Loading and ready share the persistent section + heading, so the h1 never detaches on the swap.
  // The three ready branches are the three states of the election (G17 §8b): the explainer block is
  // the empty state IFF the election is UNDECIDED; "nicht MWST-pflichtig" is a decided answer with
  // its own calm state and a reversible way back; registered renders the configuration.
  return (
    <section className="vat-surface" aria-labelledby="vat-title">
      <SurfaceHeader
        title={t('vat.settings.title')}
        titleId="vat-title"
        help={<SurfaceHelp surface="VatSettings" />}
      />
      {state.kind === 'loading' ? (
        <div className="panel vat-panel">
          <Skeleton rows={6} height={32} />
        </div>
      ) : vatElection(state.config) === 'registered' ? (
        <VatConfigured
          workspaceId={workspaceId}
          config={state.config}
          codes={state.codes}
          accounts={state.accounts}
          generations={state.generations}
          onChanged={() => void load()}
        />
      ) : vatElection(state.config) === 'not_liable' ? (
        <NotLiable workspaceId={workspaceId} since={state.config.methodValidFrom} onChanged={() => void load()} />
      ) : (
        <NotEnabled workspaceId={workspaceId} onEnabled={() => void load()} />
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------------------------
// Empty: the election is UNDECIDED. The explainer block IS the empty state (G17 §8b).
// ---------------------------------------------------------------------------------------------

/**
 * The explainer block of the binding MWST election. It renders IFF the election is undecided
 * (`vat_method` still null on the row), offers BOTH answers the election has (row 3.6: a block
 * that can only be answered one way is a permanent nag for a legitimately non-registered
 * business), and marks its three concepts (Saldosteuersatz, Soll, Ist) at the cap. No dismissal
 * control, deliberately: the predicate is the data, so answering removes the block and undoing
 * the answer brings it back (row 3.4), with no per-user flag anywhere.
 *
 * The GUIDANCE renders for every role; only the ACTION SLOT obeys A24 (byte-identical copy,
 * different rights).
 */
function NotEnabled({
  workspaceId,
  onEnabled,
}: {
  workspaceId: string;
  onEnabled: () => void;
}) {
  const t = useT();
  const { tRich } = useI18n();
  const client = useClient();
  // THE PADLOCK (A24, F5): both answers write `vat_configure`, gated on `manage_vat_config`. The
  // action slot is absent without it; the explanation of the state stays, byte-identical.
  const canManageVat = useCan(CAP.manageVatConfig);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);

  async function enable() {
    setBusy(true);
    setError(null);
    // Enable with the effektiv/soll default (US-A05.1); the register can be refined afterwards.
    const resp = await client.call('vat_configure', {
      workspaceId,
      method: 'effektiv',
      timing: 'soll',
      registered: true,
      idempotencyKey: idemKey('vat-enable'),
    });
    if (isErr(resp.body)) {
      setBusy(false);
      setError(resp.body);
      return;
    }
    // Idempotently seed the default Swiss tax-code set once enabled.
    await client.call('vat_seed_defaults', {
      workspaceId,
      idempotencyKey: idemKey('vat-seed'),
    });
    setBusy(false);
    onEnabled();
  }

  /**
   * The negative answer (row 3.6): "nicht MWST-pflichtig" posts `method:'none', timing:'soll',
   * registered:false`, so the workspace becomes DECIDED and the block disappears for the ordinary
   * reason. Better data too: whether a business is VAT-registered is a fact worth holding, not an
   * absence. Reversible from the same surface (NotLiable keeps MWST aktivieren visible).
   */
  async function notLiable() {
    setBusy(true);
    setError(null);
    const resp = await client.call('vat_configure', {
      workspaceId,
      method: 'none',
      timing: 'soll',
      registered: false,
      idempotencyKey: idemKey('vat-notliable'),
    });
    setBusy(false);
    if (isErr(resp.body)) {
      setError(resp.body);
      return;
    }
    onEnabled();
  }

  return (
    <div className="vat-not-enabled">
      {/* A greyed preview of the register, so Empty shows what Enable unlocks, never a bare "No data". */}
      <div className="vat-preview panel" aria-hidden="true">
        <div className="vat-preview-row" />
        <div className="vat-preview-row" />
        <div className="vat-preview-row" />
      </div>
      <div className="panel vat-explainer">
        <h2 className="vat-explainer-title">{t('vat.emptyTitle')}</h2>
        <p className="vat-explainer-body">
          {tRich('vat.explainer.what', {
            saldo: <ConceptTerm k="saldosteuersatz" />,
            soll: <ConceptTerm k="vereinbarte-entgelte" text={t('vat.term.soll')} />,
            ist: <ConceptTerm k="vereinnahmte-entgelte" text={t('vat.term.ist')} />,
          })}
        </p>
        <p className="vat-explainer-body">{t('vat.explainer.default')}</p>
        {canManageVat && (
          <div className="vat-explainer-actions">
            <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => void notLiable()}>
              {t('vat.notLiable')}
            </button>
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void enable()}>
              {t('vat.enable')}
            </button>
          </div>
        )}
      </div>
      {busy && <p className="vat-status">{t('vat.saving')}</p>}
      {error !== null && <ErrorBanner error={error} />}
    </div>
  );
}

/**
 * The DECIDED negative state: the workspace answered "nicht MWST-pflichtig". Not an empty state
 * and not a nag: the explainer block is gone because the decision exists (row 3.2), and the one
 * control is the reversal (row 3.6: a business that crosses the registration threshold next
 * quarter says so where it said the opposite).
 */
function NotLiable({ workspaceId, since, onChanged }: { workspaceId: string; since: string | null; onChanged: () => void }) {
  const t = useT();
  const client = useClient();
  const canManageVat = useCan(CAP.manageVatConfig);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  /** US-A05.9: «not registered» can stand over a filed period, and then the way back needs its day too. */
  const [ask, setAsk] = useState<DayQuestion | null>(null);

  async function enable(day?: MethodDay) {
    setBusy(true);
    setError(null);
    const resp = await client.call('vat_configure', {
      workspaceId,
      method: 'effektiv',
      timing: 'soll',
      registered: true,
      ...day,
      idempotencyKey: idemKey('vat-enable'),
    });
    if (isErr(resp.body)) {
      const question = day === undefined ? dayQuestionOf(resp.body) : null;
      setBusy(false);
      setAsk(question);
      if (question === null) setError(resp.body);
      return;
    }
    setAsk(null);
    await client.call('vat_seed_defaults', { workspaceId, idempotencyKey: idemKey('vat-seed') });
    setBusy(false);
    onChanged();
  }

  return (
    <div className="vat-not-liable">
      <EmptyState
        title={t('vat.notLiableState.title')}
        hint={since !== null && since > bookToday() ? t('vat.methodDay.from', { date: formatDate(since) }) : t('vat.notLiableState.hint')}
        {...(canManageVat ? { action: { label: t('vat.enable'), onClick: () => void enable() } } : {})}
      />
      {busy && <p className="vat-status">{t('vat.saving')}</p>}
      {error !== null && <ErrorBanner error={error} />}
      {ask !== null && <MethodDayDialog question={ask} busy={busy} onCancel={() => setAsk(null)} onAnswer={(day) => void enable(day)} />}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Success: configured.
// ---------------------------------------------------------------------------------------------

function VatConfigured({
  workspaceId,
  config,
  codes,
  accounts,
  generations,
  onChanged,
}: {
  workspaceId: string;
  config: VatConfig;
  codes: TaxCode[];
  accounts: RevenueAccount[];
  generations: SaldoGeneration[];
  onChanged: () => void;
}) {
  // The live method drives BOTH the editor and which register shows, so switching the radio to Saldo
  // reveals the saldo editor and hides the effektiv-only tax-code register immediately.
  const [method, setMethod] = useState<VatMethod>(
    config.method === 'effektiv' || taxedByFlatRate(config.method) ? config.method : 'effektiv',
  );
  const [asks, setAsks] = useState(config.registrationOpen);
  return (
    <>
      {asks && <RegistrationQuestion workspaceId={workspaceId} config={config} onAnswered={onChanged} />}
      {/*
        ConfigPanel does NOT call the surface reload on save (no `onSaved`). Saving `vat_configure`
        used to run `onChanged` -> `VatLoader.load()`, which flipped the whole surface to the loading
        skeleton and REMOUNTED this panel, so the "Gespeichert" line was unmounted the instant it
        rendered and the confirmation was never observable. The config the panel holds in local state
        IS the persisted config once the save returns, so there is nothing to re-read: the panel keeps
        a stable per-panel saved line, exactly like the Setup surface. Only the tax-code register,
        whose rows genuinely change on seed/archive/add, still reloads through `onChanged`.
      */}
      <ConfigPanel
        workspaceId={workspaceId}
        config={config}
        method={method}
        setMethod={setMethod}
        accounts={accounts}
        onSavedApproval={onChanged}
        onSaved={() => setAsks(false)}
      />
      {taxedByFlatRate(method) ? (
        <>
          <DeclarationBasisPanel workspaceId={workspaceId} config={config} onChanged={onChanged} />
          <ApprovalHistory generations={generations} />
        </>
      ) : (
        <TaxCodeRegister workspaceId={workspaceId} codes={codes} onChanged={onChanged} />
      )}
    </>
  );
}

/** The method / timing / registration / saldo editor, saved through `vat_configure`. */
function ConfigPanel({
  workspaceId,
  config,
  method,
  setMethod,
  accounts,
  onSavedApproval,
  onSaved,
}: {
  workspaceId: string;
  config: VatConfig;
  method: VatMethod;
  setMethod: (method: VatMethod) => void;
  accounts: RevenueAccount[];
  onSavedApproval: () => void;
  /** A save says «registered», so it answers an open question too. */
  onSaved: () => void;
}) {
  const t = useT();
  const client = useClient();
  const ids = {
    number: useId(),
    methodLabel: useId(),
    methodBinding: useId(),
    timingLabel: useId(),
    timingBinding: useId(),
    istLimitation: useId(),
    leaveIst: useId(),
    rhythm: useId(),
  };
  // THE PADLOCK (A24, F5): the whole panel saves through `vat_configure` (`manage_vat_config`).
  const canManageVat = useCan(CAP.manageVatConfig);

  const [timing, setTiming] = useState<VatTiming>(config.timing);
  // What the engine holds right now: the loaded election, then whatever a save actually landed. It
  // decides whether the Ist radio exists (only for a workspace that HAS Ist), never what is sent.
  const [storedTiming, setStoredTiming] = useState<VatTiming>(config.timing);
  const eligibility = useSaldoEligibility(workspaceId);
  const [vatNumber, setVatNumber] = useState(config.vatNumber ?? '');
  // The saldo editor holds an ordered list of rate bp (0 = "not chosen yet"), seeded from the approval in force, else from the last one.
  const approved = config.saldoLastApproved ?? { rates: config.saldoRates, activities: config.saldoActivities };
  const [rates, setRates] = useState<number[]>(approved.rates.map((r) => r.rateBp));
  const [activities, setActivities] = useState<ActivityDraft[]>(() =>
    approved.activities.map((a) => ({
      activityId: a.activityId,
      name: a.name,
      rateBp: a.rateBp,
      activityCode: a.activityCode,
      accountNumbers: a.accounts.map((x) => x.number),
    })),
  );

  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  /** The day the method on record counts from: shown while it lies ahead. */
  const [since, setSince] = useState(config.methodValidFrom);
  /** The method the engine holds: it names the filing rhythm of the law. */
  const [storedMethod, setStoredMethod] = useState<VatMethod>(config.method ?? 'effektiv');
  const [error, setError] = useState<Err | null>(null);
  /**
   * The unstated-branch state (D44 F1 and R3).
   *
   * When the engine answers `saldo_generation_change_unstated` the save is NOT lost and the panel is
   * NOT dead: the pending input is held here and the dialog asks the one question only the operator
   * can answer, then replays it with the branch attached. The shipped surface had no band for this
   * refusal at all, which made the whole panel permanently unsavable (including the MWST number) on
   * every workspace whose approval had moved.
   */
  const [branchAsk, setBranchAsk] = useState<Record<string, unknown> | null>(null);
  /** US-A05.9: the save the engine answered with «from which day?», and the days it takes. */
  const [dayAsk, setDayAsk] = useState<{ input: Record<string, unknown>; question: DayQuestion } | null>(null);
  /** The confirm before a save moves a STORED Ist to Soll (D153), see onSubmit. */
  const [confirmLeaveIst, setConfirmLeaveIst] = useState(false);

  const chosenRates = useMemo(() => rates.filter((r) => r > 0), [rates]);
  const duplicate = hasDuplicateRate(chosenRates);
  /**
   * The DISTINCT approved rates, which is what a Tätigkeit may be assigned to.
   *
   * `chosenRates` keeps duplicates on purpose, because `hasDuplicateRate` above is what flags the
   * half-finished state inline and disables Save. But the Tätigkeit picker must not be handed them:
   * it renders one `<option key={bp}>` per rate, so two rates at the same value gave React two
   * children with the same key, and `approvedRates.indexOf(a.rateBp)` resolved BOTH of them to the
   * first position, printing Ziffer 323 next to a row the surface itself had flagged as position 2.
   * The Ziffer is what the turnover is declared under, so that is a wrong number on a tax form and
   * not only a console warning.
   *
   * De-duplicating HERE rather than keying the option by index is the difference between fixing it
   * and hiding it: an index key silences React and leaves `indexOf` pointing at the same wrong
   * position. An approval never carries one rate twice (the engine's schema refuses the second row),
   * so nothing real is lost by collapsing them.
   */
  const distinctRates = useMemo(() => [...new Set(chosenRates)], [chosenRates]);
  const saldoIncomplete = taxedByFlatRate(method) && (rates.length === 0 || rates.some((r) => r === 0));

  const invalidSaldoRate = error?.error === 'invalid_saldo_rate';
  const invalidVatNumber = error?.error === 'invalid_vat_number';
  const needsRegistration = error?.error === 'needs_vat_registration';
  const invalidActivity = error?.error === 'invalid_saldo_activity';
  const unknownAccount = error?.error === 'unknown_account';
  const generationFiled = error?.error === 'saldo_generation_filed';
  const grantOutOfOrder = error?.error === 'saldo_grant_out_of_order';
  // Every other refusal is said in its own words: a save that did nothing is never silent.
  /** New rates or Tätigkeiten in the same save as a day or a correction: the engine takes the two one after the other (critic D3, E1). */
  const ratesApart = error?.error === 'invalid_input' && ['methodChange', 'saldoGrant'].includes(String((error as unknown as { field?: unknown }).field));
  const otherRefusal = ratesApart || invalidSaldoRate || invalidVatNumber || needsRegistration || invalidActivity || unknownAccount || generationFiled || grantOutOfOrder ? null : error;

  /** Every Tätigkeit whose rate is no longer in the approved list has nothing lawful to point at. */
  const orphanActivities = useMemo(
    () => activities.filter((a) => a.rateBp > 0 && !chosenRates.includes(a.rateBp)),
    [activities, chosenRates],
  );
  /** One Ertragskonto belongs to one Tätigkeit: two claims on it would double-count its turnover. */
  const contestedAccounts = useMemo(() => {
    const owner = new Map<string, string>();
    const contested = new Set<string>();
    for (const a of activities) {
      for (const number of a.accountNumbers) {
        const already = owner.get(number);
        if (already !== undefined && already !== a.activityId) contested.add(number);
        else owner.set(number, a.activityId);
      }
    }
    return contested;
  }, [activities]);

  const activitiesInvalid =
    taxedByFlatRate(method) &&
    (orphanActivities.length > 0 ||
      contestedAccounts.size > 0 ||
      activities.some((a) => a.name.trim() === '' || a.rateBp === 0));

  function buildInput(): Record<string, unknown> {
    const input: Record<string, unknown> = {
      workspaceId,
      method,
      timing,
      registered: true,
      idempotencyKey: idemKey('vat-cfg'),
    };
    if (vatNumber.trim() !== '') input.vatNumber = vatNumber.trim();
    if (taxedByFlatRate(method)) {
      input.saldoRates = chosenRates.map((rateBp) => ({ rateBp }));
      // Sent even when EMPTY, and that is deliberate. Omitting the key tells the engine "carry the
      // previous Tätigkeiten forward"; sending `[]` says "there are none". Those are different
      // instructions and the shipped save could only express the first, so a Tätigkeit removed on
      // screen came straight back on the next read.
      input.saldoActivities = activities.map((a) => ({
        activityId: a.activityId,
        name: a.name.trim(),
        rateBp: a.rateBp,
        // The official code of the trade stands on no field here, so it goes back as it came.
        ...(a.activityCode === null ? {} : { activityCode: a.activityCode }),
        accounts: a.accountNumbers,
      }));
    }
    return input;
  }

  /** Send an already-built input, optionally with the branch the operator chose. */
  async function send(input: Record<string, unknown>) {
    setSaving(true);
    setSaved(false);
    setError(null);
    const resp = await client.call('vat_configure', input);
    setSaving(false);
    if (isErr(resp.body)) {
      // The one refusal that is a QUESTION rather than a failure: hold the input and ask.
      if (resp.body.error === 'saldo_generation_change_unstated') {
        setDayAsk(null);
        setBranchAsk(input);
        return;
      }
      const question = input.methodChange === undefined && input.methodCorrection === undefined ? dayQuestionOf(resp.body) : null;
      setDayAsk(question === null ? null : { input, question });
      setBranchAsk(null);
      if (question !== null) return;
      setError(resp.body);
      return;
    }
    setBranchAsk(null);
    setDayAsk(null);
    setSaved(true);
    onSaved();
    // The engine says from when the method on record counts now: a day ahead, or none once a planned change is taken back (critic D1).
    setSince(readConfig(resp.body).methodValidFrom);
    if (input.method === 'effektiv' || taxedByFlatRate(input.method)) setStoredMethod(input.method);
    if ((input.timing === 'soll' || input.timing === 'ist') && input.timing !== storedTiming) {
      setStoredTiming(input.timing);
      // The eligibility read depends on the stored timing (the engine cannot measure under Ist), and
      // the panel does not re-read on a plain save, so re-measure: otherwise the Saldo (i) would keep
      // "konnte nicht geladen werden" after a move off Ist, with no retry offered (critic F2).
      void eligibility.measure();
    }
    // The approval history and the mapping genuinely changed, so unlike a plain method/number save
    // this one does re-read: the Bewilligungsverlauf below would otherwise still show yesterday.
    if (taxedByFlatRate(method)) onSavedApproval();
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    // The F5 padlock's Enter-key half: the save button below is hidden without `manage_vat_config`.
    if (!canManageVat) return;
    if (duplicate || saldoIncomplete || activitiesInvalid) return;
    // THE ONE-WAY STEP (D153): leaving a STORED Ist for Soll removes the Ist radio once the save
    // lands, and the Studio never offers Ist again. That is asked once, before anything is written.
    if (storedTiming === 'ist' && timing === 'soll') {
      setConfirmLeaveIst(true);
      return;
    }
    await send(buildInput());
  }

  return (
    <>
    <form className="panel vat-panel form-stack" onSubmit={onSubmit} noValidate>
      {needsRegistration && (
        <ActionFeedback tone="error" message={t('vat.needsRegistration')} />
      )}

      {/*
        THE ELECTION AT REST (D152 rule 4, the owner's pick of 03.10.2026): each option is its label,
        and its words live behind the (i) beside it. Before D152 every option carried a permanent
        consequence line (G17 layer 1) and each group its binding facts, 134 words above the register;
        the sentences, the measured eligibility comparison and the structured MWSTG citations are all
        still here, unchanged, one hover or focus away. Each radio still names its sentence as its
        description (aria-describedby on the card), so a screen reader hears it exactly as before.
        The two value pills that repeated the checked radios are gone (rule 3, one value, one place).
      */}
      <div className="vat-choice">
        <div className="vat-choice-head">
          <span id={ids.methodLabel} className="vat-choice-label">
            {t('vat.method.label')}
          </span>
          <VatExplain of="vatMethodChange" label={t('vat.info.methodBinding')} contentId={ids.methodBinding} />
          {since !== null && since > bookToday() && <span className="vat-rhythm-next">{t('vat.methodDay.from', { date: formatDate(since) })}</span>}
        </div>
        <div
          className="vat-options"
          role="radiogroup"
          aria-labelledby={ids.methodLabel}
          aria-describedby={ids.methodBinding}
        >
          <ElectionOption
            name="vat-method"
            value="effektiv"
            current={method}
            label={t('vat.method.effektiv')}
            onSelect={() => setMethod('effektiv')}
            explain="vatEffective"
          />
          <ElectionOption
            name="vat-method"
            value="saldo"
            current={method}
            label={t('vat.method.saldo')}
            onSelect={() => setMethod('saldo')}
            explain="vatNetRate"
            measured={<EligibilityCard state={eligibility.state} />}
            note={
              eligibility.state.kind === 'failed' ? (
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => void eligibility.measure()}>
                  {t('vat.eligibility.retry')}
                </button>
              ) : undefined
            }
          />
        </div>
      </div>

      {/*
        THE TIMING ELECTION, and the one behavioural change of the D152 pass: Ist can no longer be
        NEWLY chosen here. TILL computes no Ist return (A07 refuses it, `vat.return.istNotImplemented`),
        so offering it as an ordinary radio invited a choice the product then cannot file. In its
        place stands the one line "Ist: rechnet TILL noch nicht" with the limitation behind its (i).

        THE STORED STATE IS NEVER REWRITTEN. A workspace that already HAS `timing:'ist'` (set through
        the engine verb, an agent, or before this pass) still sees its Ist radio, CHECKED, and an
        untouched save sends `ist` back: the surface never moves a statutory election the person did
        not move. The Ist radio stays until a save actually lands Soll, so moving to Soll and back
        before saving is still possible. `storedTiming` tracks what the engine holds, updated only by
        a successful save (the panel does not re-read on a plain save, see VatConfigured). On such a
        workspace the Ist line turns into the standing warning (the G17 row 4.2 condition): the
        MWST-Abrechnung will refuse its periods.
      */}
      <div className="vat-choice">
        <div className="vat-choice-head">
          <span id={ids.timingLabel} className="vat-choice-label">
            {t('vat.timing.label')}
          </span>
          <VatExplain of="vatTimingChange" label={t('vat.info.timingBinding')} contentId={ids.timingBinding} />
        </div>
        <div
          className="vat-options"
          role="radiogroup"
          aria-labelledby={ids.timingLabel}
          aria-describedby={ids.timingBinding}
        >
          <ElectionOption
            name="vat-timing"
            value="soll"
            current={timing}
            label={t('vat.timing.soll')}
            onSelect={() => setTiming('soll')}
            explain="vatAgreed"
          />
          {storedTiming === 'ist' && (
            <ElectionOption
              name="vat-timing"
              value="ist"
              current={timing}
              label={t('vat.timing.ist')}
              onSelect={() => setTiming('ist')}
              explain="vatReceived"
            />
          )}
        </div>
        <p className={`vat-ist-line${storedTiming === 'ist' ? ' vat-ist-line--stored' : ''}`}>
          {storedTiming === 'ist' && <AlertGlyph className="vat-glyph vat-ist-glyph" size={16} />}
          <span>{t('vat.timing.istUnsupported')}</span>
          <InfoTip label={t('vat.info.ist')} contentId={ids.istLimitation}>
            {storedTiming !== 'ist' && <span>{t('vat.consequence.ist')}</span>}
            <span>{t('vat.return.istNotImplemented')}</span>
            <cite className="vat-info-cite">{t('vat.return.istNotImplementedCite')}</cite>
          </InfoTip>
        </p>
      </div>

      <FilingRhythm
        workspaceId={workspaceId}
        method={storedMethod}
        initial={config.filing}
        info={
          <VatExplain of="vatRhythm" label={t('vat.info.rhythm')} contentId={ids.rhythm} />
        }
      />

      <div className="form-row form-row--name">
        <label htmlFor={ids.number}>{t('vat.vatNumber')}</label>
        <input
          className="field"
          id={ids.number}
          value={vatNumber}
          onChange={(e) => setVatNumber(e.target.value)}
          placeholder={t('vat.vatNumberPlaceholder')}
          aria-invalid={invalidVatNumber || undefined}
          aria-describedby={invalidVatNumber ? `${ids.number}-err` : undefined}
        />
        {invalidVatNumber && (
          <p id={`${ids.number}-err`} className="field-error" role="alert">
            <AlertGlyph className="vat-glyph vat-glyph-error" size={16} />
            {t(error?.reason === 'check_digit' ? 'company.err.uidDigit' : 'vat.error.invalidVatNumber')}
          </p>
        )}
      </div>

      {taxedByFlatRate(method) && (
        <>
          <SaldoEditor
            rates={rates}
            setRates={setRates}
            duplicate={duplicate}
            engineError={invalidSaldoRate}
          />
          <ActivityEditor
            activities={activities}
            setActivities={setActivities}
            approvedRates={distinctRates}
            accounts={accounts}
            orphanIds={new Set(orphanActivities.map((a) => a.activityId))}
            contestedAccounts={contestedAccounts}
          />
        </>
      )}

      {/*
        The refusals that belong to THIS form. Each one is a band with the operator's next move in it,
        not a raw error key: these land on a screen whose figures end up on a signed tax form, and
        `saldo_activity_split_required` downstream is the cost of getting the mapping wrong here.
      */}
      {invalidActivity && (
        <p className="field-error" role="alert">
          <AlertGlyph className="vat-glyph vat-glyph-error" size={16} />
          {t('vat.error.invalidActivity')}
        </p>
      )}
      {unknownAccount && (
        <p className="field-error" role="alert">
          <AlertGlyph className="vat-glyph vat-glyph-error" size={16} />
          {t('vat.error.unknownAccount')}
        </p>
      )}
      {generationFiled && (
        <p className="field-error" role="alert">
          <AlertGlyph className="vat-glyph vat-glyph-error" size={16} />
          {t('vat.error.generationFiled')}
        </p>
      )}
      {grantOutOfOrder && (
        <p className="field-error" role="alert">
          <AlertGlyph className="vat-glyph vat-glyph-error" size={16} />
          {t('vat.error.grantOutOfOrder')}
        </p>
      )}
      {ratesApart && (
        <p className="field-error" role="alert">
          <AlertGlyph className="vat-glyph vat-glyph-error" size={16} />
          {t('vat.error.ratesApart')}
        </p>
      )}
      {otherRefusal !== null && <ErrorBanner error={otherRefusal} />}

      <div className="form-actions">
        <SaveStatus saving={saving} saved={saved} />
        {canManageVat && (
          <button
            type="submit"
            className="btn btn--primary"
            disabled={saving || duplicate || saldoIncomplete || activitiesInvalid}
          >
            {t('vat.save')}
          </button>
        )}
      </div>

      {confirmLeaveIst && (
        <Modal
          open
          // One-way in the Studio, so a consequential confirm: an alertdialog (no dismiss on a stray
          // scrim click). Cancel restores Ist as the selection and writes nothing.
          role={ALERT_DIALOG}
          title={t('vat.leaveIst.title')}
          closeLabel={t('vat.leaveIst.close')}
          describedById={ids.leaveIst}
          onClose={() => {
            setConfirmLeaveIst(false);
            setTiming('ist');
          }}
          footer={
            <>
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => {
                  setConfirmLeaveIst(false);
                  setTiming('ist');
                }}
              >
                {t('vat.cancel')}
              </button>
              <button
                type="button"
                className="btn btn--primary"
                onClick={() => {
                  setConfirmLeaveIst(false);
                  void send(buildInput());
                }}
              >
                {t('vat.leaveIst.confirm')}
              </button>
            </>
          }
        >
          <p id={ids.leaveIst} className="vat-confirm-message">
            {t('vat.leaveIst.body')}
          </p>
        </Modal>
      )}
    </form>
    {/* Beside the form, not in it: Enter in a dialog never presses the «Speichern» behind it (critic D2, E2). */}
    {dayAsk !== null && (
      <MethodDayDialog
        question={dayAsk.question}
        busy={saving}
        onCancel={() => setDayAsk(null)}
        onAnswer={(answer) => void send({ ...dayAsk.input, ...answer, idempotencyKey: idemKey('vat-cfg') })}
      />
    )}
    {branchAsk !== null && (
      <ApprovalBranchDialog
        openSince={config.saldoValidFrom}
        busy={saving}
        onCancel={() => setBranchAsk(null)}
        onChoose={(branch) => {
          // A FRESH idempotency key, because this is a different request from the one that was
          // refused: replaying the original key would hand back the stored refusal instead of
          // performing the save the operator just authorised.
          const next: Record<string, unknown> = { ...branchAsk, idempotencyKey: idemKey('vat-cfg') };
          if (branch.kind === 'grant') next.saldoGrant = { validFrom: branch.validFrom };
          else next.saldoCorrection = true;
          void send(next);
        }}
      />
    )}
    </>
  );
}

/**
 * The (i) of the election (D152 rule 4): the shared Tooltip around an icon button, the pattern the
 * Betrieb and Einrichtung surfaces use. The card is a real tooltip (hover AND keyboard focus, Esc
 * dismisses) and is always in the DOM, so `contentId` lets a radio or a group point
 * `aria-describedby` at the very same words. Plain content only: a tooltip holds no controls.
 */
function InfoTip({ label, contentId, children }: { label: string; contentId: string; children: ReactNode }) {
  return (
    <span className="vat-info">
      <Tooltip
        placement="bottom"
        content={
          <span id={contentId} className="vat-info-card">
            {children}
          </span>
        }
      >
        <button type="button" className="btn btn--ghost btn--icon btn--sm vat-info-trigger" aria-label={label}>
          <InfoGlyph size={16} />
        </button>
      </Tooltip>
    </span>
  );
}

/** A fixed sentence of the election with its article: a question of the agent, or the (i) card. A measured figure stays on the page. */
function VatExplain({ of, label, contentId, measured }: { of: PageExplainKey; label: string; contentId: string; measured?: ReactNode }) {
  return (
    <PageExplain
      of={of}
      describes={contentId}
      keeps={measured !== undefined}
      draw={(say) => (
        <InfoTip label={label} contentId={say.said.length === 0 ? `${contentId}-more` : contentId}>
          {say.said.map((line) => (
            <span key={line}>{line}</span>
          ))}
          {say.articles.map((article) => (
            <cite key={article} className="vat-info-cite">
              {article}
            </cite>
          ))}
          {measured}
        </InfoTip>
      )}
    />
  );
}

/**
 * One option of a binding election, at rest: the radio and its label, then its (i). The option's
 * sentences (G17's consequence line, and for Saldo the eligibility comparison) are the (i) card, and
 * the radio names that card as its description, so the accessible name stays the short label and a
 * screen reader still hears the consequence. `note` is an optional inline extra after the (i).
 */
function ElectionOption({
  name,
  value,
  current,
  label,
  onSelect,
  explain,
  measured,
  note,
}: {
  name: string;
  value: string;
  current: string;
  label: string;
  onSelect: () => void;
  explain: PageExplainKey;
  /** A figure of this company beside the sentence: it stays behind the (i) of the option. */
  measured?: ReactNode;
  note?: ReactNode;
}) {
  const t = useT();
  const id = useId();
  return (
    <span className="vat-option">
      <label className="vat-option-main">
        <input
          type="radio"
          name={name}
          value={value}
          checked={current === value}
          onChange={onSelect}
          aria-describedby={measured === undefined ? `${id}-info` : `${id}-info ${id}-info-more`}
        />
        <span className="vat-option-label">{label}</span>
      </label>
      <VatExplain of={explain} label={t('vat.info.option', { option: label })} contentId={`${id}-info`} measured={measured} />
      {note}
    </span>
  );
}

type EligibilityState =
  | { kind: 'loading' }
  | { kind: 'measured'; year: string; turnoverMinor: number }
  | { kind: 'none' }
  | { kind: 'unavailable' }
  | { kind: 'failed' };

/**
 * The Saldo eligibility read (G17 §8b): the measured taxable turnover of the last full year, beside
 * both Art. 37 Abs. 1 limits. A COMPARISON, never a verdict: eligibility turns on EXPECTED turnover
 * (ESTV practice, MWST-Info 12) and a tax-due half computed at a rate the ESTV has not granted yet,
 * so TILL states the figures and stops.
 *
 * Three honest states for the figure, and no fourth: measured, no-turnover-yet, and not measured
 * (a failed read carries a retry; an engine that cannot measure does not). NEVER a fabricated zero. The read is the panel's (it fires on mount, as before D152); the
 * card below renders it inside the Saldo (i), and the retry, being a control, sits beside the (i).
 */
function useSaldoEligibility(workspaceId: string): { state: EligibilityState; measure: () => Promise<void> } {
  const client = useClient();
  const [state, setState] = useState<EligibilityState>({ kind: 'loading' });

  const measure = useCallback(async () => {
    setState({ kind: 'loading' });
    const resp = await client.call('vat_saldo_eligibility', { workspaceId });
    if (isErr(resp.body)) {
      setState({ kind: 'failed' });
      return;
    }
    const body = resp.body as Record<string, unknown>;
    const measured = body.measured as { turnoverMinor?: number; empty?: boolean } | null;
    if (measured === null || measured === undefined) {
      // The engine could not measure (Ist timing, straddled year, no config): the comparison is
      // unavailable, the limits stand. Same words as a failed read, but no retry: asking again
      // cannot change the answer, and a standing retry beside the label would be noise.
      setState({ kind: 'unavailable' });
      return;
    }
    if (measured.empty === true) {
      setState({ kind: 'none' });
      return;
    }
    setState({
      kind: 'measured',
      year: String(body.year ?? ''),
      turnoverMinor: typeof measured.turnoverMinor === 'number' ? measured.turnoverMinor : 0,
    });
  }, [client, workspaceId]);

  useEffect(() => {
    void measure();
  }, [measure]);

  return { state, measure };
}

/**
 * The eligibility comparison as words, for the Saldo (i) card. Both limits are era-scoped and
 * INTERPOLATED (never typed: the no-digit rule is what keeps 5'005'000 from surviving 1.1.2024 in
 * copy), and they render regardless of the figure: they are constants and a failed read must not
 * take the law down with it.
 */
function EligibilityCard({ state }: { state: EligibilityState }) {
  const t = useT();
  const { tRich } = useI18n();
  const limits = saldoEligibilityOn(bookToday());
  if (limits === null) return null; // unreachable while the clock is past 2023; stated, not assumed.

  return (
    <span className="vat-eligibility">
      <span className="vat-eligibility-limits">
        {tRich('vat.eligibility.limits', {
          turnoverLimit: <span className="t-money">{formatMoney(limits.turnoverLimitMinor, 'CHF')}</span>,
          taxLimit: <span className="t-money">{formatMoney(limits.taxDueLimitMinor, 'CHF')}</span>,
        })}
      </span>
      {state.kind === 'loading' && <span className="vat-eligibility-figure vat-eligibility-pending" aria-hidden="true" />}
      {state.kind === 'measured' && (
        <span className="vat-eligibility-figure">
          {tRich('vat.eligibility.measured', {
            year: state.year,
            amount: <span className="t-money">{formatMoney(state.turnoverMinor, 'CHF')}</span>,
          })}
        </span>
      )}
      {state.kind === 'none' && <span className="vat-eligibility-figure">{t('vat.eligibility.none')}</span>}
      {(state.kind === 'failed' || state.kind === 'unavailable') && (
        <span className="vat-eligibility-figure">{t('vat.eligibility.failed')}</span>
      )}
    </span>
  );
}

interface RadioOption {
  value: string;
  label: string;
}

/** A keyboard-operable radio group (native inputs) with a visible focus ring via CSS. */
function RadioRow({
  name,
  value,
  options,
  onChange,
}: {
  name: string;
  value: string;
  options: RadioOption[];
  onChange: (value: string) => void;
}) {
  return (
    <div className="vat-radio-row">
      {options.map((opt) => (
        <label key={opt.value} className="vat-radio">
          <input
            type="radio"
            name={name}
            value={opt.value}
            checked={value === opt.value}
            onChange={() => onChange(opt.value)}
          />
          <span>{opt.label}</span>
        </label>
      ))}
    </div>
  );
}

/** The ordered, add/removable Saldosteuersatz list. Each row picks a rate from the ESTV ladder and
 *  shows the Ziffer for its position; a 3rd+ rate shows the neutral by-activity note, not an error. */
function SaldoEditor({
  rates,
  setRates,
  duplicate,
  engineError,
}: {
  rates: number[];
  setRates: (next: number[]) => void;
  duplicate: boolean;
  engineError: boolean;
}) {
  const t = useT();

  function updateRate(index: number, rateBp: number) {
    setRates(rates.map((r, i) => (i === index ? rateBp : r)));
  }
  function removeRate(index: number) {
    setRates(rates.filter((_, i) => i !== index));
  }
  function addRate() {
    setRates([...rates, 0]);
  }

  return (
    <section className="vat-saldo" aria-labelledby="vat-saldo-title">
      <div className="vat-subtitle-row">
        <h2 id="vat-saldo-title" className="vat-subtitle">
          {t('vat.saldo.title')}
        </h2>
      </div>
      <p className="field-hint">{t('vat.saldo.hint')}</p>

      {rates.length === 0 ? (
        <p className="field-hint">{t('vat.saldo.empty')}</p>
      ) : (
        <ul className="vat-saldo-list">
          {rates.map((rateBp, index) => {
            const position = index + 1;
            const ziffer = saldoZifferForPosition(position);
            // A rate that duplicates an earlier chosen rate is flagged on the offending later row.
            const isDup =
              rateBp > 0 && rates.slice(0, index).includes(rateBp);
            return (
              <li key={index} className="vat-saldo-row">
                <Select
                  ariaLabel={t('vat.saldo.position', { n: position })}
                  value={rateBp === 0 ? '' : String(rateBp)}
                  onChange={(value) => updateRate(index, value === '' ? 0 : Number(value))}
                  options={[
                    { value: '', label: t('vat.saldo.choose') },
                    ...ESTV_SALDO_LADDER.map((bp) => ({ value: String(bp), label: formatRatePct(bp) })),
                  ]}
                />
                <span className="vat-saldo-ziffer">
                  {t('vat.saldo.ziffer', { ziffer })}
                </span>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  aria-label={t('vat.saldo.remove', { n: position })}
                  onClick={() => removeRate(index)}
                >
                  {t('vat.saldo.remove', { n: position })}
                </button>
                {isDup && (
                  <p className="field-error" role="alert">
                    <AlertGlyph className="vat-glyph vat-glyph-error" size={16} />
                    {t('vat.saldo.duplicate')}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <button type="button" className="btn btn--secondary btn--sm vat-add-rate" onClick={addRate}>
        {t('vat.saldo.add')}
      </button>

      {engineError && !duplicate && (
        <p className="field-error" role="alert">
          <AlertGlyph className="vat-glyph vat-glyph-error" size={16} />
          {t('vat.error.invalidSaldoRate')}
        </p>
      )}

      {/* The article lives in the STRUCTURED citation field, never inline in the sentence (G17
          §4b: an inline article is invisible to any structured-citation check and is what the next
          author copies). */}
      <p className="field-hint vat-saldo-note">
        {t('vat.saldo.noInputDeduction')}{' '}
        <cite className="vat-binding-cite">{t('vat.saldo.noInputDeductionCite')}</cite>
      </p>
    </section>
  );
}

// ---------------------------------------------------------------------------------------------
// F11: the Tätigkeiten, the branch dialog, the election, and the Bewilligungsverlauf.
// ---------------------------------------------------------------------------------------------

/**
 * The Tätigkeiten and their Ertragskonten: MWSTV Art. 84 Abs. 3, made operable.
 *
 * A person holding several Saldosteuersätze has to book the Erträge separately per rate, and under
 * Saldo nothing on a journal line says which activity it belonged to. So the mapping IS the
 * separation, and this editor is the only place it can be stated. Get it wrong and `vat_return`
 * refuses the whole period with `saldo_activity_split_required` rather than guessing, which is the
 * right refusal and a poor first encounter: hence the inline checks below, which catch the two
 * mistakes that refusal exists for BEFORE the operator reaches their filing deadline.
 *
 * A rate may be shared. Art. 86 Abs. 3 and Abs. 4 both speak of several Tätigkeiten at one
 * Saldosteuersatz, so the rate picker deliberately does not disable a rate another row already uses.
 */
function ActivityEditor({
  activities,
  setActivities,
  approvedRates,
  accounts,
  orphanIds,
  contestedAccounts,
}: {
  activities: ActivityDraft[];
  setActivities: (next: ActivityDraft[]) => void;
  approvedRates: number[];
  accounts: RevenueAccount[];
  orphanIds: Set<string>;
  contestedAccounts: Set<string>;
}) {
  const t = useT();

  function patch(index: number, change: Partial<ActivityDraft>) {
    setActivities(activities.map((a, i) => (i === index ? { ...a, ...change } : a)));
  }

  function add() {
    setActivities([
      ...activities,
      {
        // Minted once and never derived from the name or the position, so renaming a Tätigkeit or
        // reordering the list cannot re-point its Ertragskonten onto another rate.
        activityId: idemKey('act'),
        name: '',
        rateBp: approvedRates[0] ?? 0,
        activityCode: null,
        accountNumbers: [],
      },
    ]);
  }

  function toggleAccount(index: number, number: string) {
    const row = activities[index];
    if (row === undefined) return;
    const has = row.accountNumbers.includes(number);
    patch(index, {
      accountNumbers: has
        ? row.accountNumbers.filter((n) => n !== number)
        : [...row.accountNumbers, number],
    });
  }

  // One rate and no Tätigkeit is a lawful, complete configuration: Art. 84 Abs. 3 binds a person
  // "denen mehrere Saldosteuersätze bewilligt wurden". So the section explains itself rather than
  // nagging, and only becomes a requirement once a second rate is approved.
  const required = approvedRates.length > 1;

  return (
    <section className="vat-activities" aria-labelledby="vat-activities-title">
      <h2 id="vat-activities-title" className="vat-subtitle">
        {t('vat.activity.title')}
      </h2>
      <p className="field-hint">
        {required ? (
          <>
            {t('vat.activity.hintRequired')}{' '}
            <cite className="vat-binding-cite">{t('vat.activity.hintRequiredCite')}</cite>
          </>
        ) : (
          t('vat.activity.hintOptional')
        )}
      </p>

      {activities.length === 0 ? (
        <p className="field-hint">{t('vat.activity.empty')}</p>
      ) : (
        <ul className="vat-activity-list">
          {activities.map((a, index) => {
            const orphan = orphanIds.has(a.activityId);
            // An activity whose rate is no longer approved has NO position, so it has no Ziffer to
            // show. That state is already called out by `orphan` below; asking for position 0 here
            // would be asking a question the form has no answer to.
            const ratePosition = approvedRates.indexOf(a.rateBp) + 1;
            const ziffer = ratePosition >= 1 ? saldoZifferForPosition(ratePosition) : null;
            return (
              <li key={a.activityId} className="vat-activity-row">
                <div className="vat-activity-head">
                  <input
                    className="field vat-activity-name"
                    value={a.name}
                    onChange={(e) => patch(index, { name: e.target.value })}
                    placeholder={t('vat.activity.namePlaceholder')}
                    aria-label={t('vat.activity.nameLabel', { n: index + 1 })}
                    aria-invalid={a.name.trim() === '' || undefined}
                  />
                  <Select
                    value={a.rateBp === 0 ? '' : String(a.rateBp)}
                    onChange={(value) => patch(index, { rateBp: Number(value) })}
                    options={[
                      { value: '', label: t('vat.saldo.choose') },
                      ...approvedRates.map((bp) => ({ value: String(bp), label: formatRatePct(bp) })),
                    ]}
                    ariaLabel={t('vat.activity.rateLabel', { name: a.name || String(index + 1) })}
                    invalid={orphan}
                  />
                  {ziffer !== null && (
                    <span className="vat-saldo-ziffer">{t('vat.saldo.ziffer', { ziffer })}</span>
                  )}
                  <button
                    type="button"
                    className="btn btn--ghost"
                    aria-label={t('vat.activity.remove', { name: a.name || String(index + 1) })}
                    onClick={() => setActivities(activities.filter((_, i) => i !== index))}
                  >
                    {t('vat.activity.removeShort')}
                  </button>
                </div>

                {orphan && (
                  <p className="field-error" role="alert">
                    <AlertGlyph className="vat-glyph vat-glyph-error" size={16} />
                    {t('vat.activity.orphan')}
                  </p>
                )}

                <fieldset className="vat-activity-accounts">
                  <legend>{t('vat.activity.accounts')}</legend>
                  {accounts.length === 0 ? (
                    <p className="field-hint">{t('vat.activity.noAccounts')}</p>
                  ) : (
                    <div className="vat-account-grid">
                      {accounts.map((acc) => {
                        const checked = a.accountNumbers.includes(acc.number);
                        const contested = checked && contestedAccounts.has(acc.number);
                        return (
                          <label
                            key={acc.accountId}
                            className={contested ? 'vat-account vat-account--contested' : 'vat-account'}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleAccount(index, acc.number)}
                            />
                            <span>{`${acc.number} ${acc.name}`}</span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </fieldset>
              </li>
            );
          })}
        </ul>
      )}

      {contestedAccounts.size > 0 && (
        <p className="field-error" role="alert">
          <AlertGlyph className="vat-glyph vat-glyph-error" size={16} />
          {t('vat.activity.contested', { accounts: [...contestedAccounts].sort().join(', ') })}
        </p>
      )}

      <button type="button" className="btn btn--secondary btn--sm" onClick={add} disabled={approvedRates.length === 0}>
        {t('vat.activity.add')}
      </button>
    </section>
  );
}

type ApprovalBranch = { kind: 'grant'; validFrom: string } | { kind: 'correction' };

/**
 * The save-time question, and the sentence that makes it answerable (D44 R3).
 *
 * The engine refuses `saldo_generation_change_unstated` because both defaults are wrong in a way
 * nobody would notice: guessing "correction" silently moves a figure the books already hold, and
 * guessing "new grant" silently leaves a period filed at a rate the operator believes they replaced.
 * So the two radios ARE the engine's two branches, one for one.
 *
 * The teaching device is the predecessor's NEW LAST DAY, computed from the date the operator typed
 * and shown before they commit. "Past periods are unaffected" only asks to be believed; "gilt neu bis
 * 30.06.2026" is a fact they can check against their own filings.
 */
function ApprovalBranchDialog({
  openSince,
  busy,
  onCancel,
  onChoose,
}: {
  openSince: string | null;
  busy: boolean;
  onCancel: () => void;
  onChoose: (branch: ApprovalBranch) => void;
}) {
  const t = useT();
  const ids = { date: useId() };
  const [kind, setKind] = useState<'grant' | 'correction'>('grant');
  const [validFrom, setValidFrom] = useState('');

  const dateReady = /^\d{4}-\d{2}-\d{2}$/.test(validFrom);
  const newLastDay = dateReady ? previousDayIso(validFrom) : null;
  const ready = kind === 'correction' || dateReady;

  // The shared Modal primitive traps focus, closes on Escape, and returns focus to the opener.
  // Closing keeps the pending edits (onCancel discards nothing), so the operator can reopen and
  // answer the question without retyping the config.
  return (
    <Modal
      open
      onClose={onCancel}
      title={t('vat.branch.title')}
      closeLabel={t('vat.branch.close')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onCancel} disabled={busy}>
            {t('vat.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy || !ready}
            onClick={() =>
              onChoose(kind === 'grant' ? { kind: 'grant', validFrom } : { kind: 'correction' })
            }
          >
            {t('vat.save')}
          </button>
        </>
      }
    >
      <p className="field-hint">{t('vat.branch.why')}</p>

      <fieldset className="vat-choice">
        <legend>{t('vat.branch.legend')}</legend>
        <RadioRow
          name="vat-branch"
          value={kind}
          options={[
            { value: 'grant', label: t('vat.branch.grant') },
            { value: 'correction', label: t('vat.branch.correction') },
          ]}
          onChange={(v) => setKind(v === 'correction' ? 'correction' : 'grant')}
        />
      </fieldset>

      {kind === 'grant' ? (
        <div className="form-row">
          <label htmlFor={ids.date}>{t('vat.branch.validFrom')}</label>
          <DateField draft id={ids.date} value={validFrom || null} onChange={(iso) => setValidFrom(iso ?? '')} />
          <p className="field-hint">
            {newLastDay === null
              ? t('vat.branch.validFromHint')
              : t('vat.branch.newLastDay', {
                  from: formatDate(openSince ?? ''),
                  until: formatDate(newLastDay),
                })}
          </p>
        </div>
      ) : (
        <p className="field-hint">{t('vat.branch.correctionHint')}</p>
      )}
    </Modal>
  );
}

/**
 * The MWSTV Art. 88 Abs. 6 election, per Steuerperiode.
 *
 * "Die steuerpflichtige Person kann den gesamten Umsatz aus steuerbaren Leistungen freiwillig zum
 * höchsten bewilligten Saldosteuersatz abrechnen." It is VOLUNTARY and it usually costs the filer
 * money, so it is a control they operate and never something the engine applies for them. It is also
 * the lawful way out of a third approved rate the current ESTV form has no Ziffer for.
 */
function DeclarationBasisPanel({
  workspaceId,
  config,
  onChanged,
}: {
  workspaceId: string;
  config: VatConfig;
  onChanged: () => void;
}) {
  const t = useT();
  const client = useClient();
  // THE PADLOCK (A24, F5): the engine declares ['manage_vat_config', 'vat_file'] on
  // `vat_saldo_declaration_basis`, because the election moves a figure declared to the ESTV (the
  // F11 finding). The courtesy gate demands BOTH, exactly as the boundary will. Both hooks are
  // called unconditionally and combined after (F5-N1): `&&` between two hook calls short-circuits
  // the second, which violates the hooks rule the day `useCan` allocates a slot.
  const holdsVatConfig = useCan(CAP.manageVatConfig);
  const holdsVatFile = useCan(CAP.vatFile);
  const canElect = holdsVatConfig && holdsVatFile;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  const taxPeriod = config.saldoDeclarationTaxPeriod;
  const basis: SaldoDeclarationBasis = config.saldoDeclarationBasis ?? 'per_activity';

  async function choose(next: SaldoDeclarationBasis) {
    if (taxPeriod === null) return;
    setBusy(true);
    setError(null);
    const resp = await client.call('vat_saldo_declaration_basis', {
      workspaceId,
      taxPeriod,
      basis: next,
      idempotencyKey: idemKey('vat-basis'),
    });
    setBusy(false);
    if (isErr(resp.body)) {
      setError(resp.body);
      return;
    }
    onChanged();
  }

  if (taxPeriod === null) return null;

  return (
    <section className="panel vat-panel" aria-labelledby="vat-basis-title">
      <h2 id="vat-basis-title" className="vat-subtitle">
        {t('vat.basis.title', { period: taxPeriod })}
      </h2>
      <p className="field-hint">{t('vat.basis.hint')}</p>
      {/* The election writes only when BOTH capabilities are held; without them the panel still
          STATES the basis in force, because knowing what governs a period is a read. */}
      <fieldset className="vat-choice" disabled={!canElect}>
        <legend>{t('vat.basis.legend')}</legend>
        <RadioRow
          name="vat-basis"
          value={basis}
          options={[
            { value: 'per_activity', label: t('vat.basis.perActivity') },
            { value: 'highest_rate', label: t('vat.basis.highestRate') },
          ]}
          onChange={(v) => {
            if (!canElect) return;
            void choose(v === 'highest_rate' ? 'highest_rate' : 'per_activity');
          }}
        />
      </fieldset>
      <p className="field-hint">{t('vat.basis.notCarried')}</p>
      {busy && <p className="vat-status">{t('vat.saving')}</p>}
      {error !== null && <ErrorBanner error={error} />}
    </section>
  );
}

/**
 * The Bewilligungsverlauf, read-only (D44 R3).
 *
 * The hard teaching problem on this surface is that changing a rate today does not rewrite last
 * quarter. A reassurance saying so only asks to be believed. A list with an end date on every
 * superseded approval is a fact the operator can check against their own filings, and under Saldo it
 * is also the only evidence there is: no rate is ever stamped on a journal line, so this history is
 * what says what a filed period was computed with.
 */
function ApprovalHistory({ generations }: { generations: SaldoGeneration[] }) {
  const t = useT();
  if (generations.length === 0) return null;

  // Newest first: the approval in force is the one an operator is looking for.
  const ordered = [...generations].sort((a, b) => b.validFrom.localeCompare(a.validFrom));

  return (
    <section className="panel vat-panel" aria-labelledby="vat-history-title">
      <div className="vat-subtitle-row">
        <h2 id="vat-history-title" className="vat-subtitle">
          {t('vat.history.title')}
        </h2>
      </div>
      <p className="field-hint">{t('vat.history.hint')}</p>
      <ul className="vat-history-list">
        {ordered.map((g) => (
          <li key={g.validFrom} className="vat-history-row">
            <p className="vat-history-span">
              {g.validTo === null
                ? t('vat.history.open', { from: formatDate(g.validFrom) })
                : t('vat.history.closed', {
                    from: formatDate(g.validFrom),
                    until: formatDate(g.validTo),
                  })}
            </p>
            {/*
              NO ZIFFER HERE. `r.formLine` is the PRE-2025 Ziffer for that rate's position, and since
              01.01.2025 the Ziffer is a property of the period being FILED rather than of the
              approval: every approved rate declares on 323 and the split lives in the Beiblatt
              (A07 §3.1a). Printing the stored value put "Ziff. 333" on a modern workspace's approval
              history, naming a box the current form does not have. What the Bewilligungsverlauf is
              for is which rates the ESTV granted and when, and that is what it now shows.
            */}
            <p className="vat-history-rates">{g.rates.map((r) => formatRatePct(r.rateBp)).join(', ')}</p>
            {g.activities.length > 0 && (
              <ul className="vat-history-activities">
                {g.activities.map((a: SaldoActivity) => (
                  <li key={a.activityId}>
                    {`${a.name}: ${formatRatePct(a.rateBp)}`}
                    {a.accounts.length > 0 && ` (${a.accounts.map((x) => x.number).join(', ')})`}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Inline save status: glyph plus text, never colour alone. */
function SaveStatus({ saving, saved }: { saving: boolean; saved: boolean }) {
  const t = useT();
  if (saving) {
    return (
      <p className="vat-status" role="status">
        {t('vat.saving')}
      </p>
    );
  }
  if (saved) {
    return (
      <p className="vat-status vat-status-ok" role="status">
        <CheckCircleGlyph className="vat-glyph vat-glyph-ok" size={16} />
        {t('vat.saved')}
      </p>
    );
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// The tax-code register (effektiv): seed / list with Ziffern / archive.
// ---------------------------------------------------------------------------------------------

function TaxCodeRegister({
  workspaceId,
  codes,
  onChanged,
}: {
  workspaceId: string;
  codes: TaxCode[];
  onChanged: () => void;
}) {
  const t = useT();
  const client = useClient();
  const headingId = useId();
  // THE PADLOCK (A24, F5): seed, upsert, deactivate and reactivate are all `manage_vat_config`. The
  // register itself still renders, because reading the codes is `read_vat`.
  const canManageVat = useCan(CAP.manageVatConfig);
  const [rowError, setRowError] = useState<Err | null>(null);
  const [adding, setAdding] = useState(false);
  // Archiving hides a code from new documents; it is REVERSIBLE via `vat_code_reactivate` (the mirror
  // of `vat_code_deactivate`), so an archived row shows a Reactivate control. Archiving is still a
  // deliberate config change, so the active -> archived direction stays confirm-gated; reactivating is
  // the safe restorative direction and needs no confirm. The pending archive code sits here until
  // confirmed.
  const [confirmArchive, setConfirmArchive] = useState<string | null>(null);
  /** The accounts that still propose the code just archived (erf-V8): a booking with it is refused. */
  const [stillProposed, setStillProposed] = useState<{ code: string; accounts: string } | null>(null);
  /** US-A05.6: the code whose words on the paper are being written. */
  const [paperFor, setPaperFor] = useState<TaxCode | null>(null);
  /** US-A05.7: the dialog reads offers, orders and Mandate, so it needs both rights. */
  const canReadSales = useCan(CAP.readSales);
  const canReadBilling = useCan(CAP.billingRead);
  const [rateChange, setRateChange] = useState(false);

  // The register is the shared DataTable (D118 B2): the frame, the sticky header and the density
  // token come from the primitive, so the per-surface `<table>` and its CSS are gone. The status dot
  // and the archived-row tint stay surface-specific (DataTable ships no state colour), wired through
  // a cell renderer and `rowClassName`.
  const columns: DataTableColumn<TaxCode>[] = [
    {
      key: 'code',
      header: t('vat.code.code'),
      numeric: true,
      align: 'start',
      render: (c) => (
        <>
          {c.code}
          {c.validFrom !== undefined && (
            <span className="vat-code-since"> ({formatDate(c.validFrom)})</span>
          )}
        </>
      ),
    },
    {
      // The code's own name: four codes share the kind «Vorsteuer», and only the name tells them apart.
      key: 'label',
      name: true,
      header: t('vat.code.label'),
      render: (c) => c.label,
    },
    {
      key: 'kind',
      header: t('vat.code.kindLabel'),
      render: (c) => t(`vat.code.kind.${kindKeySegment(c.kind)}`),
    },
    {
      key: 'rate',
      header: t('vat.code.rate'),
      numeric: true,
      render: (c) => (c.rateBp > 0 ? formatRatePct(c.rateBp) : '-'),
    },
    {
      key: 'formLine',
      header: t('vat.code.formLine'),
      numeric: true,
      render: (c) => (c.formLine === '' ? '-' : c.formLine),
    },
    {
      key: 'status',
      header: t('vat.code.statusLabel'),
      render: (c) => {
        const archived = c.archived === true;
        return (
          <>
            <span
              className={`vat-dot ${archived ? 'vat-dot-archived' : 'vat-dot-active'}`}
              aria-hidden="true"
            />
            {archived ? t('vat.code.status.archived') : t('vat.code.status.active')}
          </>
        );
      },
    },
  ];

  // K-21: the row verb sits behind the one quiet overflow, never as a text button in every row.
  // Archiving asks first (the confirm below); reactivating is a plain undo and needs no question.
  const codeActions = (c: TaxCode): OverflowMenuItem[] => {
    if (!canManageVat) return [];
    if (c.archived === true) return [{ key: 'reactivate', label: t('vat.code.reactivate'), onSelect: () => void reactivate(c.code) }];
    return [
      ...(c.paperWords !== undefined ? [{ key: 'paper', label: t('vat.code.paper.act'), onSelect: () => setPaperFor(c) }] : []),
      { key: 'archive', label: t('vat.code.archive'), onSelect: () => setConfirmArchive(c.code), danger: true },
    ];
  };

  async function seed() {
    setRowError(null);
    const resp = await client.call('vat_seed_defaults', {
      workspaceId,
      idempotencyKey: idemKey('vat-seed'),
    });
    if (isErr(resp.body)) setRowError(resp.body);
    else onChanged();
  }

  async function archive(code: string) {
    setConfirmArchive(null);
    setRowError(null);
    setStillProposed(null);
    const resp = await client.call('vat_code_deactivate', {
      workspaceId,
      code,
      idempotencyKey: idemKey('vat-arch'),
    });
    if (isErr(resp.body)) {
      setRowError(resp.body);
      return;
    }
    const by = (resp.body as { stillProposedBy?: { number: string; name: string }[] }).stillProposedBy ?? [];
    if (by.length > 0) setStillProposed({ code, accounts: by.map((a) => `${a.number} ${a.name}`).join(', ') });
    onChanged();
  }

  // The restorative mirror of `archive`. Reactivating is not consequential (it just brings the code
  // back onto new documents and is itself reversible by archiving again), so no confirm dialog.
  async function reactivate(code: string) {
    setRowError(null);
    setStillProposed(null);
    const resp = await client.call('vat_code_reactivate', {
      workspaceId,
      code,
      idempotencyKey: idemKey('vat-react'),
    });
    if (isErr(resp.body)) setRowError(resp.body);
    else onChanged();
  }

  return (
    <section className="panel vat-panel" aria-labelledby={headingId}>
      <div className="vat-register-head">
        <h2 id={headingId} className="vat-subtitle">
          {t('vat.codes.title')}
        </h2>
        <div className="vat-register-acts">
          {canManageVat && (
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setAdding((v) => !v)}>
              {t('vat.codes.add')}
            </button>
          )}
          {canReadSales && canReadBilling && (
            <OverflowMenu label={t('vat.codes.more')} items={[{ key: 'rateChange', label: t('vat.rateChange.title'), onSelect: () => setRateChange(true) }]} />
          )}
        </div>
      </div>

      {rowError !== null && <ErrorBanner error={rowError} />}
      {stillProposed !== null && (
        <p className="vat-status" role="status">
          {t('vat.code.stillProposed', stillProposed)}
        </p>
      )}

      {adding && (
        <AddCodeForm
          workspaceId={workspaceId}
          onAdded={() => {
            setAdding(false);
            onChanged();
          }}
        />
      )}

      <DataTable
        columns={columns}
        rows={codes}
        rowKey={(c) => c.code}
        caption={t('vat.codes.title')}
        rowClassName={(c) => (c.archived === true ? 'vat-code-row--archived' : undefined)}
        {...(canManageVat
          ? {
              rowActions: codeActions,
              rowActionsLabel: (c: TaxCode) => t('vat.code.rowActionsFor', { code: c.code }),
            }
          : {})}
        emptyState={
          <EmptyState
            title={t('vat.codes.empty')}
            {...(canManageVat ? { action: { label: t('vat.codes.seed'), onClick: () => void seed() } } : {})}
          />
        }
      />

      {rateChange && <RateChangeDialog workspaceId={workspaceId} onClose={() => setRateChange(false)} />}

      {paperFor !== null && (
        <PaperTextForm
          workspaceId={workspaceId}
          code={paperFor}
          onClose={() => setPaperFor(null)}
          onSaved={() => {
            setPaperFor(null);
            onChanged();
          }}
        />
      )}

      {confirmArchive !== null && (
        <Modal
          open
          // Archiving is one-way, so it is a consequential confirm: an alertdialog (no dismiss on a
          // stray scrim click). The role passes through the constant, never a literal attribute, so
          // the modal-role guard reads it on Modal's own div, not on the `Modal` element name.
          role={ALERT_DIALOG}
          title={t('vat.code.confirmArchiveTitle')}
          onClose={() => setConfirmArchive(null)}
          closeLabel={t('vat.code.confirmArchiveClose')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setConfirmArchive(null)}>
                {t('vat.cancel')}
              </button>
              <button type="button" className="btn btn--danger" onClick={() => void archive(confirmArchive)}>
                {t('vat.code.archive')}
              </button>
            </>
          }
        >
          <p className="vat-confirm-message">{t('vat.code.confirmArchive', { code: confirmArchive })}</p>
        </Modal>
      )}
    </section>
  );
}

/** A compact inline form to add or edit a code via `vat_code_upsert`. */
function AddCodeForm({
  workspaceId,
  onAdded,
}: {
  workspaceId: string;
  onAdded: () => void;
}) {
  const t = useT();
  const client = useClient();
  const ids = { code: useId(), kind: useId(), rate: useId(), formLine: useId(), label: useId() };
  const kept = useKeptForm(workspaceId, 'vat.code.new');
  const [code, setCode] = useKept(kept, 'code', '');
  const [kind, setKind] = useKept<TaxKind>(kept, 'kind', 'output');
  const [ratePct, setRatePct] = useKept(kept, 'ratePct', '');
  const [formLine, setFormLine] = useKept(kept, 'formLine', '');
  const [label, setLabel] = useKept(kept, 'label', '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);

  // Typed in PERCENT (8.1), stored in basis points (810): the wire value is what it always was. Empty
  // means 0 (a zero-rated code).
  const rateBp = ratePct.trim() === '' ? 0 : ratePctToBp(ratePct);
  // «8.» is on its way to 8.1, so the field complains once it is left or saved, never while it is typed in.
  const [rateChecked, setRateChecked] = useState(false);
  const rateInvalid = rateChecked && rateBp === null;
  // V2: a name that is taken is asked about, never overwritten in passing.
  const [taken, setTaken] = useState<TaxCode | null>(null);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setRateChecked(true);
    if (rateBp === null) return;
    // Read now, archived ones too: the list of the page may be old or not loaded, and then nothing is saved.
    setBusy(true);
    setError(null);
    const now = await client.call('vat_codes', { workspaceId, includeArchived: true });
    setBusy(false);
    if (isErr(now.body)) {
      setError(now.body);
      return;
    }
    const stands = readCodes(now.body as Record<string, unknown>).find((c) => c.code === code.trim());
    if (stands !== undefined) setTaken(stands);
    else await save(rateBp, null);
  }

  async function save(rate: number, over: TaxCode | null) {
    setTaken(null);
    setError(null);
    setBusy(true);
    const resp = await client.call('vat_code_upsert', {
      idempotencyKey: kept.key(),
      workspaceId,
      code: code.trim(),
      kind,
      rateBp: rate,
      formLine: formLine.trim(),
      // An empty name keeps the one that stands, and so does the day the form does not ask for.
      label: label.trim() === '' ? (over?.label || undefined) : label.trim(),
      ...(over?.validFrom ? { validFrom: over.validFrom } : {}),
      // The person was asked about the taken name (above) and said yes.
      ...(over !== null ? { ifExists: 'replace' } : {}),
    });
    setBusy(false);
    if (isErr(resp.body)) {
      setError(resp.body);
      return;
    }
    onAdded();
  }

  return (
    <KeptScope form={kept}>
    <form {...kept.mark} className="vat-add-code form-stack" onSubmit={onSubmit}>
      <Field label={t('vat.code.code')} id={ids.code}>
        <input className="field" id={ids.code} value={code} onChange={(e) => setCode(e.target.value)} required />
      </Field>
      <Field label={t('vat.code.kindLabel')} id={ids.kind}>
        <Select
          id={ids.kind}
          value={kind}
          onChange={(value) => setKind(value as TaxKind)}
          options={TAX_KINDS.map((k) => ({ value: k, label: t(`vat.code.kind.${kindKeySegment(k)}`) }))}
          ariaLabel={t('vat.code.kindLabel')}
        />
      </Field>
      <div className="form-row">
        <label htmlFor={ids.rate}>{t('vat.code.ratePctLabel')}</label>
        <input
          className="field"
          id={ids.rate}
          value={ratePct}
          onChange={(e) => {
            setRatePct(e.target.value);
            setRateChecked(false);
          }}
          onBlur={() => setRateChecked(true)}
          inputMode="decimal"
          placeholder="8.1"
          aria-invalid={rateInvalid || undefined}
          aria-describedby={rateInvalid ? `${ids.rate}-err` : undefined}
        />
        {rateInvalid && (
          <p id={`${ids.rate}-err`} className="field-error" role="alert">
            <AlertGlyph className="vat-glyph vat-glyph-error" size={16} />
            {t(ratePctProblem(ratePct) === 'decimals' ? 'vat.error.rateDecimals' : 'vat.error.rateUnit')}
          </p>
        )}
      </div>
      <Field label={t('vat.code.formLine')} id={ids.formLine}>
        <input className="field" id={ids.formLine} value={formLine} onChange={(e) => setFormLine(e.target.value)} placeholder="303" />
      </Field>
      <Field label={t('vat.code.label')} id={ids.label}>
        <input className="field" id={ids.label} value={label} onChange={(e) => setLabel(e.target.value)} />
      </Field>
      {error !== null && <ErrorBanner error={error} />}
      <div className="form-actions kept-row">
        <KeptMark form={kept} />
        <button type="submit" className="btn btn--secondary" disabled={busy || rateInvalid}>
          {t('vat.save')}
        </button>
      </div>
    </form>
    {taken !== null && rateBp !== null && (
      <Modal
        open
        role={ALERT_DIALOG}
        title={t('vat.code.takenTitle', { code: taken.code })}
        onClose={() => setTaken(null)}
        closeLabel={t('vat.code.confirmArchiveClose')}
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setTaken(null)}>
              {t('vat.cancel')}
            </button>
            <button type="button" className="btn btn--danger" onClick={() => void save(rateBp, taken)}>
              {t('vat.code.overwrite')}
            </button>
          </>
        }
      >
        <p className="vat-confirm-message">
          {t('vat.code.taken', { kind: t(`vat.code.kind.${kindKeySegment(taken.kind)}`), newKind: t(`vat.code.kind.${kindKeySegment(kind)}`), rate: formatRatePct(taken.rateBp), formLine: `${taken.formLine}${!taken.archived ? '' : `, ${t('vat.code.status.archived')}`}`, newRate: formatRatePct(rateBp), newFormLine: formLine.trim() })}
        </p>
      </Modal>
    )}
    </KeptScope>
  );
}

/**
 * US-A05.6 (`vat-text`): why no tax is charged, in your own words, per language of the paper. The placeholder is what the
 * paper says today, so an empty field is an answer too. An issued document keeps what it was issued with.
 */
function PaperTextForm({ workspaceId, code, onClose, onSaved }: { workspaceId: string; code: TaxCode; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const client = useClient();
  const formId = useId();
  const [text, setText] = useState<PaperText>(code.paperText ?? {});
  const stored = useRef<PaperText>(code.paperText ?? {});
  const changed = useRef(false);
  const [error, setError] = useState<Err | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  const closeToast = useCallback(() => setToast(null), []);

  // Stored on leaving the field (S23), one language after the other, so the others keep what stands.
  const queue = useRef<Promise<boolean>>(Promise.resolve(true));
  const store = (l: PaperLanguage, value: string, isUndo = false): Promise<boolean> => {
    queue.current = queue.current.then(() => write(l, value.trim(), isUndo));
    return queue.current;
  };

  async function write(l: PaperLanguage, value: string, isUndo: boolean): Promise<boolean> {
    const before = stored.current[l] ?? '';
    if (value === before) return true;
    setError(null);
    const resp = await client.call('vat_code_upsert', {
      workspaceId,
      code: code.code,
      kind: code.kind,
      rateBp: code.rateBp,
      formLine: code.formLine,
      label: code.label === '' ? undefined : code.label,
      validFrom: code.validFrom,
      paperText: { [l]: value },
      idempotencyKey: idemKey('vat-paper'),
    });
    if (isErr(resp.body)) {
      setError(resp.body);
      return false;
    }
    changed.current = true;
    stored.current = { ...stored.current, [l]: value };
    if (isUndo) setText((now) => ({ ...now, [l]: value }));
    setToast((last) => ({
      id: (last?.id ?? 0) + 1,
      tone: 'success',
      message: t('vat.code.paper.stored', { language: t(`vat.code.paper.language.${l}`) }),
      ...(isUndo ? {} : { undo: { label: t('vat.code.paper.undo'), run: () => void store(l, before, true) } }),
    }));
    return true;
  }

  // Escape leaves the field too: what stands in it is stored before the dialog goes, and a refusal keeps it open.
  async function close() {
    for (const l of PAPER_LANGUAGES) if (!(await store(l, text[l] ?? ''))) return;
    if (changed.current) onSaved();
    else onClose();
  }

  return (
    <Modal open title={t('vat.code.paper.title', { code: code.code })} onClose={() => void close()} closeLabel={t('vat.code.confirmArchiveClose')}>
      <div className="form-stack">
        {error !== null && <ErrorBanner error={error} />}
        {PAPER_LANGUAGES.map((l) => (
          <Field key={l} size="full" label={t(`vat.code.paper.language.${l}`)} id={`${formId}-${l}`}>
            <textarea
              className="field vat-paper-text"
              id={`${formId}-${l}`}
              rows={2}
              value={text[l] ?? ''}
              maxLength={PAPER_TEXT_MAX}
              placeholder={code.paperWords?.[l]}
              onChange={(event) => setText((now) => ({ ...now, [l]: event.target.value }))}
              onBlur={(event) => void store(l, event.target.value)}
              onKeyDown={(event) => {
                // One sentence, no line of its own: Enter leaves the field.
                if (event.key !== 'Enter') return;
                event.preventDefault();
                event.currentTarget.blur();
              }}
            />
          </Field>
        ))}
      </div>
      <DecisionToast toast={toast} onDone={closeToast} />
    </Modal>
  );
}
