/**
 * Setup / CompanyProfile surface (spec A00 §6).
 *
 * Two faces in one surface, matching the A00 GUI coverage:
 *  - no workspace yet: a single centred "Set up workspace" call to action that reveals a minimal
 *    create form (`create_workspace`), then selects the new workspace. The full step-by-step wizard
 *    from the spec reaches the same end state as this create-then-edit path (US-A00.5 rationale), so
 *    this surface implements the create affordance plus the persistent settings panel rather than a
 *    separate four-step overlay.
 *  - a workspace exists: ONE first-hour profile panel (F-09, 2026-09-06), driven by
 *    `get_company_profile` for the read and, behind one save, `update_company_profile` (name, legal
 *    form, UID, MWST-Nr), `set_fiscal_config` (currency, fiscal year, only when changed),
 *    `vat_configure` + `vat_seed_defaults` (the MWST capture, only while no method is stored) and
 *    `set_creditor_profile` (IBAN, and the address once it is given). Before F-09 the same facts were
 *    three panels with three saves and the IBAN refused to save without the address; J1.1 measured
 *    26 clicks and 112 keystrokes on that face against an ideal of 9 and 60.
 *
 * D152 (the cognitive-load pass on this face): ONE Speichern for the whole page, in the surface
 * header's action slot, writing only the dirty parts (the profile panel and the eBill panel each
 * expose a `save`); the panel explainers sit behind an (i); the QR-bill issuer block is closed on load
 * unless its name really differs from the Firmenname; the custom-fields panel exists only once there
 * are fields. Measured at 1280x800: 2 explainers in the viewport to 0, two Speichern to one, one block
 * open on load to none.
 *
 * All five states render: loading (Skeleton), empty (no workspace), error (a real engine `Err` with a
 * retry), success (the profile form), and permission-denied (the padlock panel, A24 RBAC is a
 * permissive stub today but the branch is built and tested).
 *
 * A stored VAT method shows as read-only badges; changing it is the VAT settings surface's
 * period-aligned change (nav `vat`), so this surface configures VAT only ONCE, while none is stored.
 * Every visible string comes from an i18n key; no money figure appears on this form.
 */
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { StatusSuccessGlyph } from '../../components/icons';
import { useCallback, useEffect, useId, useImperativeHandle, useRef, useState, type FormEvent, type ReactNode, type Ref } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err, type RestResponse } from '../../lib/client';
import { useWorkspace, useWorkspaceId } from '../../app/workspace';
import { useT, useI18n, type I18n } from '../../i18n';
import { Skeleton, EmptyState, ErrorBanner, PermissionDenied, refusalText } from '../../components/states';
import { Select } from '../../components/Select';
import { useCan, CAP } from '../../lib/capabilities';
import { AlertGlyph, InfoGlyph, LockGlyph } from '../../components/states/glyphs';
import { Tooltip } from '../../components/Tooltip';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { ChevronDownGlyph, ChevronRightGlyph } from '../../components/icons';
import { WorkspacesPanel } from './Workspaces';
import CREDITOR_ERRORS from './creditor-error-contract.json';
import './Setup.css';

/** The structured creditor address (SIX QR-bill: all parts required before a QR-bill can render). */
interface Address {
  street?: string;
  buildingNo?: string;
  zip?: string;
  town?: string;
  country?: string;
}

/** A custom field attached to `entity_kind='workspace'` (spec §6b). Read-only here. */
interface CustomField {
  key: string;
  label: string;
  value: string;
}

/** The company profile as returned by `get_company_profile` (camelCase, per the Module 1 decision). */
interface Profile {
  name?: string;
  legalForm?: string;
  baseCurrency?: string;
  fiscalYearStart?: string;
  vatMethod?: string;
  vatAccounting?: string;
  uid?: string;
  mwstNo?: string;
  creditorName?: string;
  /** Named exactly as the engine names it. It was `address` here, which silently never bound. */
  creditorAddress?: Address;
  /** The creditor IBAN, of EITHER kind. Reads `workspace.creditor_iban`, renamed from `qr_iban`. */
  creditorIban?: string;
  /**
   * NOT engine-backed yet: `getCompanyProfile` does not return this, so it is always empty. The
   * capability that defines custom fields is the G-cluster (Wave 10). D152 rule 2: the panel renders
   * only once there are fields to show, so today it is absent rather than a panel announcing that the
   * feature does not exist (it used to, and cost 124px and two sentences on every visit).
   * This is the same shape as the `ledgerLocked` defect fixed on 2026-07-20: a field the Studio
   * declared and the engine never sent. Kept deliberately, so the panel appears the day it is sent.
   */
  customFields?: CustomField[];
  /** True once a posted entry exists: the engine then locks currency + fiscal-year (§H-FX). */
  ledgerLocked?: boolean;
  /**
   * D163: the workspace default Zahlungsfrist in days (0 to 365), or null when none is set. A document
   * whose customer or supplier has no terms of its own falls due this many days after its date.
   */
  defaultPaymentTermsDays?: number | null;
}

/** The three legal forms the §H-ENUM fixes for A00. A relabel or extra value would misclassify duty. */
const LEGAL_FORMS = ['einzelfirma', 'gmbh', 'ag'] as const;

/**
 * Days selectable per month for a fiscal-year START (D15/C1).
 *
 * February is capped at **28, not 29**, on purpose. A fiscal year start is a date that recurs every
 * single year, and 29 February does not exist in three years out of four, so offering it would let
 * an operator pick a start date that mostly is not a real day. This is not the same question as
 * "how many days does February have", which is why it is not derived from a calendar.
 */
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** A stored Standard-Zahlungsfrist as the field shows it: its digits, or blank when none is set. */
function termsText(days: number | null | undefined): string {
  return typeof days === 'number' && Number.isSafeInteger(days) && days >= 0 ? String(days) : '';
}

/** Split a stored `MM-DD` into its parts, falling back to 01-01 on anything malformed. */
function splitMonthDay(value: string): { month: number; day: number } {
  const m = /^(\d{2})-(\d{2})$/.exec(value);
  if (m === null) return { month: 1, day: 1 };
  const month = Math.min(12, Math.max(1, Number(m[1])));
  const day = Math.min(DAYS_IN_MONTH[month - 1], Math.max(1, Number(m[2])));
  return { month, day };
}

/** Month names for the active locale, so twelve of them never become twelve i18n keys per locale. */
function monthNames(locale: string): string[] {
  const fmt = new Intl.DateTimeFormat(locale, { month: 'long' });
  // 2001 is an arbitrary non-leap year: only the month index matters here.
  return Array.from({ length: 12 }, (_, i) => fmt.format(new Date(Date.UTC(2001, i, 1))));
}

/**
 * Map an engine rejection code to its field-level i18n key; unknown codes fall back generically.
 *
 * The `set_creditor_profile` half is NOT written out here: it comes from
 * `creditor-error-contract.json`, which the root suite pins to the live engine
 * (`test/setup/creditor-error-contract.test.mjs`). This file used to map `not_a_qr_iban`, a code the
 * engine stopped emitting when M-2 made a plain IBAN acceptable, so an operator typing a perfectly
 * ordinary IBAN got the generic fallback instead of the real reason. The app suite mocked the same
 * dead code, so the client's own assumption was all that was ever asserted. Add a code to the shared
 * contract file, never inline here, or that hole re-opens.
 */
const FIELD_ERR_KEY: Record<string, string> = {
  ...CREDITOR_ERRORS.codes,
  // `set_fiscal_config`'s §H-FX rejection. Not a creditor code, so not in the creditor contract.
  needs_empty_ledger: 'company.err.needsEmptyLedger',
};

function fieldErrMessage(t: I18n['t'], err: Err): string {
  const key = FIELD_ERR_KEY[err.error];
  return key !== undefined ? t(key) : refusalText(t, err);
}

/** A workspace id that arrives blank must never be threaded into a ctx verb; treat it as none. */
function isDenied(err: Err): boolean {
  return err.error === 'permission_denied' || err.error === 'forbidden';
}

// ---------------------------------------------------------------------------------------------
// Empty state: no workspace yet.
// ---------------------------------------------------------------------------------------------

/**
 * The ONE create-workspace form (`create_workspace`), shared by both faces of the surface: the
 * no-workspace call to action discloses it, and the "Arbeitsbereiche" panel's "Neuer
 * Arbeitsbereich" (D24, variant B) discloses the same form on the loaded face. There is exactly
 * one create affordance; everything else only points at it.
 */
function CreateWorkspaceForm({
  onCancel,
  framed = true,
  submitVariant = 'primary',
  seat = 'create_workspace',
}: {
  onCancel: () => void;
  framed?: boolean;
  /**
   * `primary` on the no-workspace face, where creating IS the surface's one action. The loaded
   * face passes `secondary`: its solid primary is already spent on the company save, and the tinted
   * `.btn--accent` is only for the commit of a money write (K-08, D137), which creating a workspace
   * is not (the C2 money critic, F2).
   */
  submitVariant?: 'primary' | 'secondary';
  /**
   * F-09 (J1.5 ideal step 1), per A23 US-A23.2: a NEW MANDATE beside existing books is minted
   * through `onboard_client` (the Treuhänder-facing composite: the workspace, its chart, and the
   * caller seated as accepted owner in one idempotent unit), so the roster's permission matrix is
   * authoritative from birth. The very first books on a fresh install stay `create_workspace`
   * (A00's own door; the solo case where A24 grants everything until a second mandate exists).
   */
  seat?: 'create_workspace' | 'onboard_client';
}) {
  const t = useT();
  const client = useClient();
  const navigate = useNavigate();
  const { setWorkspaceId } = useWorkspace();
  const nameId = useId();
  const legalId = useId();
  const [name, setName] = useState('');
  // The legal form is the ONE decision the ideal path asks (J1.5 D 1). Defaulted from the name's
  // own suffix as it is typed, until the person picks one by hand.
  const [legalFormPick, setLegalFormPick] = useState<string | null>(null);
  const legalForm = legalFormPick ?? legalFormFromName(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  const [idem] = useState(() =>
    typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : String(Date.now()),
  );

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const resp = await client.call(seat, {
      name,
      legalForm,
      baseCurrency: 'CHF',
      fiscalYearStart: '01-01',
      idempotencyKey: idem,
    });
    setBusy(false);
    if (isErr(resp.body)) {
      setError(resp.body);
      return;
    }
    const id = String(resp.body.workspaceId);
    setWorkspaceId(id);
    // The new books open on their home (J1.5: "the switcher lists the new mandate immediately"), and
    // the `?new=1` query that opened this form does not survive into them.
    navigate('/overview', { replace: true });
  }

  const invalidName = error?.error === 'invalid_name';
  return (
    <form className={framed ? 'setup-panel form-stack' : 'form-stack'} onSubmit={submit} noValidate>
      <div className="form-row">
        <label htmlFor={nameId}>{t('setup.name')}</label>
        <input
          className="field"
          id={nameId}
          value={name}
          onChange={(e) => setName(e.target.value)}
          aria-invalid={invalidName || undefined}
          aria-describedby={invalidName ? `${nameId}-err` : undefined}
          autoFocus
        />
        {invalidName && (
          <p id={`${nameId}-err`} className="field-error" role="alert">
            <AlertGlyph className="status-glyph status-glyph-error" size={16} />
            {t('company.err.invalidName')}
          </p>
        )}
      </div>
      <Field label={t('company.legalForm.label')} info={t('setup.legalFormHint')}>
        <Select
          id={legalId}
          value={legalForm}
          onChange={(val) => setLegalFormPick(val)}
          options={LEGAL_FORMS.map((form) => ({ value: form, label: t(`company.legalForm.${form}`) }))}
          ariaLabel={t('company.legalForm.label')}
        />
      </Field>
      {error !== null && !invalidName && <ErrorBanner error={error} />}
      <div className="form-actions">
        <button type="button" className="btn btn--secondary" onClick={onCancel} disabled={busy}>
          {t('setup.cancel')}
        </button>
        <button type="submit" className={submitVariant === 'primary' ? 'btn btn--primary' : 'btn btn--secondary'} disabled={busy}>
          {t('setup.createWorkspace')}
        </button>
      </div>
    </form>
  );
}

function CreateWorkspace() {
  const t = useT();
  const titleId = useId();
  const [open, setOpen] = useState(false);

  return (
    <section className="setup-surface" aria-labelledby={titleId}>
      <SurfaceHeader title={t('setup.title')} titleId={titleId} help={<SurfaceHelp surface="Setup" />} />
      {open ? (
        <CreateWorkspaceForm onCancel={() => setOpen(false)} />
      ) : (
        <EmptyState
          title={t('setup.emptyTitle')}
          hint={t('setup.emptyHint')}
          action={{ label: t('setup.createWorkspace'), onClick: () => setOpen(true) }}
        />
      )}
      {/* D24 variant B: with no workspace selected, the list is HOW an existing set of books gets
          re-opened, so it appears exactly when the engine knows any and stays out of a fresh
          install's way. Its footer discloses the same form as the call to action above. */}
      <WorkspacesPanel activeId={null} onlyWhenPopulated onNewWorkspace={() => setOpen(true)} />
    </section>
  );
}

// ---------------------------------------------------------------------------------------------
// Loaded profile: the persistent settings panel.
// ---------------------------------------------------------------------------------------------

/**
 * The parts of the page the ONE Speichern writes (D152 rule 3: one action, one place). Each part is
 * written through the verb that owns it, and only when it is dirty; a part that fails is named in the
 * header's one-line summary and stays dirty, so the next Speichern retries exactly that part.
 */
type PartKey = 'identity' | 'uid' | 'mwstNo' | 'fiscal' | 'vat' | 'creditor' | 'ebill' | 'terms';

/** What a panel hands the page's one save: write your dirty facts, answer with the parts that failed. */
interface PartHandle {
  save: () => Promise<PartKey[]>;
}

/** The page save's state, shown beside the one Speichern in the surface header. */
type SaveState = { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved' } | { kind: 'failed'; parts: PartKey[] };

/**
 * The one-line save state beside Speichern. Glyph plus text, never colour alone. A failure names the
 * PART that failed ("Nicht gespeichert: eBill"); the reason sits at the field, where it can be fixed.
 */
function SaveSummary({ state }: { state: SaveState }) {
  const t = useT();
  if (state.kind === 'saving') {
    return (
      <p className="status-line" role="status">
        {t('company.saving')}
      </p>
    );
  }
  if (state.kind === 'saved') {
    return (
      <p className="status-line status-ok" role="status">
        <StatusSuccessGlyph className="status-glyph status-glyph-ok" size={16} />
        {t('company.saved')}
      </p>
    );
  }
  if (state.kind === 'failed') {
    return (
      <p className="status-line status-error" role="status">
        <AlertGlyph className="status-glyph status-glyph-error" size={16} />
        {t('company.notSaved', { parts: state.parts.map((p) => t(`company.parts.${p}`)).join(', ') })}
      </p>
    );
  }
  return null;
}

/**
 * D152 rule 4, words on demand: the (i) beside a heading or a label, whose real tooltip holds the
 * explanation that used to sit under it as a paragraph. The shared `Tooltip` (aria-describedby,
 * hover and focus, Escape) around an icon button, the same (i) the composer's consequence uses.
 */
function InfoTip({ topic, children }: { topic: string; children: ReactNode }) {
  const t = useT();
  return (
    <span className="setup-info">
      <Tooltip content={children} placement="bottom">
        <button type="button" className="btn btn--ghost btn--icon btn--sm setup-info-trigger" aria-label={t('company.infoLabel', { topic })}>
          <InfoGlyph size={16} />
        </button>
      </Tooltip>
    </span>
  );
}

function Panel({ title, info, children }: { title: string; info?: ReactNode; children: ReactNode }) {
  const headingId = useId();
  return (
    <section className="setup-panel" aria-labelledby={headingId}>
      <div className="setup-panel-head">
        <h2 id={headingId} className="setup-panel-title">
          {title}
        </h2>
        {info !== undefined && <InfoTip topic={title}>{info}</InfoTip>}
      </div>
      {children}
    </section>
  );
}

// ---------------------------------------------------------------------------------------------
// The first-hour panel (F-09, J1.1 ideal step 3): legal form, MWST method and IBAN asked ONCE.
// ---------------------------------------------------------------------------------------------

/**
 * The legal form a company name already states. "Mara Design GmbH" is a GmbH and "Bergblick AG" an
 * AG; anything else defaults to the Einzelfirma the engine also defaults to. A DEFAULT, never a
 * decision taken away: the select stays on the panel and the stored value always wins over the guess.
 */
export function legalFormFromName(name: string): (typeof LEGAL_FORMS)[number] {
  if (/\bGmbH\s*$/i.test(name.trim())) return 'gmbh';
  if (/\bAG\s*$/.test(name.trim())) return 'ag';
  return 'einzelfirma';
}

/** The MWST choice the first-hour panel offers while the workspace has no method yet (A05 US-A05.1). */
const VAT_CHOICES = ['effektiv', 'saldo', 'none'] as const;

/** D257 item 2: the workspace setting that decides what the MWST choice pre-selects (D172). */
const VAT_PRESELECT_SETTING = 'vat.setup_preselect';

/** The stored pre-selection when it is `effektiv`, else `none` (also for an unreadable answer). */
function vatPresetOf(body: unknown): 'none' | 'effektiv' {
  const setting = body !== null && typeof body === 'object' ? (body as { setting?: unknown }).setting : undefined;
  const value = setting !== null && typeof setting === 'object' ? (setting as { value?: unknown }).value : undefined;
  return value === 'effektiv' ? 'effektiv' : 'none';
}

type FirstHourError =
  | { field: 'name' | 'uid' | 'mwstNo' | 'legalForm' | 'fiscal' | 'vat' | 'iban' | 'address' | 'creditorName' | 'terms' | 'generic'; err: Err };

/**
 * Map one refusal onto the field that caused it. `set_creditor_profile`'s half is the shared
 * contract file (pinned to the engine by the root suite); the identity and fiscal verbs' codes are
 * listed here because those verbs have no such contract yet.
 */
function fieldFor(verb: string, err: Err): FirstHourError {
  if (verb === 'set_creditor_profile') {
    if (err.error === 'invalid_iban' || err.error === 'iban_not_ch_li') return { field: 'iban', err };
    if (err.error === 'needs_structured_address' || err.error === 'illegal_character' || err.error === 'invalid_country') return { field: 'address', err };
    if (err.error === 'field_too_long') return { field: (err as { field?: unknown }).field === 'creditorName' ? 'creditorName' : 'address', err };
    if (err.error === 'invalid_name') return { field: 'creditorName', err };
    return { field: 'generic', err };
  }
  if (verb === 'update_company_profile') {
    if (err.error === 'invalid_name') return { field: 'name', err };
    if (err.error === 'invalid_uid') return { field: 'uid', err };
    if (err.error === 'invalid_mwst_no') return { field: 'mwstNo', err };
    if (err.error === 'invalid_legal_form') return { field: 'legalForm', err };
    if (err.error === 'invalid_payment_terms_days') return { field: 'terms', err };
    return { field: 'generic', err };
  }
  if (verb === 'set_fiscal_config') return { field: 'fiscal', err };
  if (verb === 'vat_configure' || verb === 'vat_seed_defaults') return { field: 'vat', err };
  return { field: 'generic', err };
}

const IDENTITY_ERR_KEY: Record<string, string> = {
  invalid_uid: 'company.err.invalidUid',
  invalid_mwst_no: 'company.err.invalidMwstNo',
  invalid_legal_form: 'company.err.invalidLegalForm',
  invalid_payment_terms_days: 'company.err.invalidPaymentTermsDays',
};

/** The Studio's own refusal for a terms value that is not a whole number of days (never sent: `Number` would make it NaN). */
const TERMS_NOT_DAYS: Err = { ok: false, error: 'invalid_payment_terms_days' };

/** The terms field as typed: blank (no default) or digits only. */
const TERMS_RE = /^\d+$/;

/**
 * The Studio's own refusal for a stored value cleared to blank. The engine reads an omitted UID,
 * MWST-Nr, IBAN or issuer name as "keep what is stored" (`companyProfile.ts`), and refuses an
 * explicit blank, so no verb can remove one: sending the save would report "Gespeichert" while the
 * old value stays. The part is refused here instead, stays dirty, and the field says the way out.
 */
const CANNOT_CLEAR: Err = { ok: false, error: 'studio_cannot_clear' };

function firstHourErrMessage(t: I18n['t'], e: FirstHourError): string {
  if (e.err.error === CANNOT_CLEAR.error) return t(`company.err.cannotClear.${e.field}`);
  if (e.field === 'vat') return t('company.err.vatFailed');
  const key = FIELD_ERR_KEY[e.err.error] ?? IDENTITY_ERR_KEY[e.err.error];
  return key !== undefined ? t(key) : refusalText(t, e.err);
}

/** The stored facts the first-hour panel's fields are compared against to decide what is dirty. */
interface Baseline {
  name: string;
  legalForm: string;
  uid: string;
  mwstNo: string;
  baseCurrency: string;
  fiscalYearStart: string;
  iban: string;
  creditorName: string;
  street: string;
  buildingNo: string;
  zip: string;
  town: string;
  country: string;
  /** D163: the Standard-Zahlungsfrist as the field shows it: digits, or blank for none. */
  terms: string;
}

/**
 * THE ONE PROFILE PANEL. Before F-09 the same facts lived in three panels with three saves (the
 * legal form in the fiscal panel, the MWST method on `/vat` only, the IBAN in a creditor panel that
 * refused to save without five address fields), and J1.1 measured 26 clicks and 112 keystrokes
 * against an ideal of 9 and 60. Now: name, legal form, MWST method and IBAN on one panel, with the
 * Swiss defaults pre-set (the legal form from the name, MWST effektiv on agreed consideration,
 * registered) and everything read-once behind two disclosures.
 *
 * ONE SAVE FOR THE PAGE (D152 rule 3). The panel holds no button of its own: the surface header's one
 * Speichern calls `save` through the ref, and the panel writes through the verbs that own each fact,
 * never a composite, and only for the parts that are DIRTY (the field differs from what the engine
 * stores): `update_company_profile` (name, legal form, UID, MWST-Nr), `set_fiscal_config` (currency
 * and fiscal year: the §H-FX lock refuses a change after the first posting), `vat_configure` +
 * `vat_seed_defaults` (only while no method is stored: a later change is the period-aligned change
 * `/vat` owns) and `set_creditor_profile` (IBAN, name, and the address when it was given). A legal form
 * guessed from the name and the pre-set MWST choice are dirty until saved, because the engine does not
 * hold them yet. Each refusal lands on its field; a part that failed keeps its old baseline, so it
 * stays dirty and the next Speichern retries it.
 *
 * THE ADDRESS IS A DEFERRAL, NOT A GATE. The engine stores the IBAN without it (F-09) and the
 * QR-bill asks for it when the first bill renders. The QR-bill issuer block is closed on load unless
 * its name really differs from the Firmenname (D152 rule 5); closed, it says itself in one line.
 */
function FirstHourPanel({
  workspaceId,
  profile,
  onSaved,
  ref,
}: {
  workspaceId: string;
  profile: Profile;
  onSaved: () => void;
  ref: Ref<PartHandle>;
}) {
  const t = useT();
  const client = useClient();
  const { locale } = useI18n();
  const ids = {
    name: useId(),
    legalForm: useId(),
    vat: useId(),
    vatTiming: useId(),
    iban: useId(),
    creditorName: useId(),
    street: useId(),
    buildingNo: useId(),
    zip: useId(),
    town: useId(),
    country: useId(),
    uid: useId(),
    mwstNo: useId(),
    currency: useId(),
    fyStart: useId(),
    terms: useId(),
    lockNote: useId(),
    addressRegion: useId(),
    moreRegion: useId(),
  };

  const address = profile.creditorAddress ?? {};
  // What the engine stores. A part is dirty while its fields differ from this; a part that saved moves
  // its slice of the baseline to what was sent, a part that failed keeps the old one.
  const [baseline, setBaseline] = useState<Baseline>(() => ({
    name: profile.name ?? '',
    legalForm: profile.legalForm ?? '',
    uid: profile.uid ?? '',
    mwstNo: profile.mwstNo ?? '',
    baseCurrency: profile.baseCurrency ?? 'CHF',
    fiscalYearStart: profile.fiscalYearStart ?? '01-01',
    iban: profile.creditorIban ?? '',
    creditorName: profile.creditorName ?? '',
    street: address.street ?? '',
    buildingNo: address.buildingNo ?? '',
    zip: address.zip ?? '',
    town: address.town ?? '',
    country: address.country ?? 'CH',
    terms: termsText(profile.defaultPaymentTermsDays),
  }));

  const [name, setName] = useState(profile.name ?? '');
  const [legalForm, setLegalForm] = useState<string>(profile.legalForm ?? legalFormFromName(profile.name ?? ''));
  // The MWST choice is asked ONCE: while the workspace has no method. Afterwards the badges say what
  // is stored and `/vat` owns the change (it is period-aligned, not a field on a form).
  const vatUnset = profile.vatMethod == null;
  /**
   * D257 item 2 (beta audit A1): what the choice PRE-SELECTS is the workspace setting
   * `vat.setup_preselect`, `none` by default and while it is unread, and an untouched `none` saves
   * nothing: no first Speichern (an IBAN alone, say) registers the book for MWST unless a person picked
   * it. `vatPicked` is the person's own pick; a touched timing counts as one. A pre-selected `effektiv`
   * (the setting's alternative) saves as before. Saldo never saves here: it needs the approved rates,
   * which only `/vat` asks for (audit A2, `invalid_saldo_rate`), so picking it shows the way there.
   */
  const [vatPreset, setVatPreset] = useState<'none' | 'effektiv'>('none');
  const [vatPicked, setVatPicked] = useState<(typeof VAT_CHOICES)[number] | null>(null);
  const vatChoice = vatPicked ?? vatPreset;
  const setVatChoice = (choice: (typeof VAT_CHOICES)[number]) => setVatPicked(choice);
  const [vatTiming, setVatTimingRaw] = useState<'soll' | 'ist'>('soll');
  const setVatTiming = (timing: 'soll' | 'ist') => {
    setVatTimingRaw(timing);
    setVatPicked(vatChoice);
  };
  useEffect(() => {
    if (!vatUnset) return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key: VAT_PRESELECT_SETTING }).then(
      ({ body }) => {
        if (live && !isErr(body) && vatPresetOf(body) === 'effektiv') setVatPreset('effektiv');
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId, vatUnset]);
  const [vatDone, setVatDone] = useState(false);
  /**
   * Set when `vat_configure` landed and the default code set still has to be seeded; cleared only
   * when `vat_seed_defaults` lands. It outlives the re-read that flips `vatUnset` (the method is
   * stored by then), so a failed seed stays dirty and the next Speichern retries the SEED alone,
   * never re-sending `vat_configure`.
   */
  const [seedPending, setSeedPending] = useState(false);
  const [iban, setIban] = useState(profile.creditorIban ?? '');
  const hasStoredAddress = Boolean(address.street && address.buildingNo && address.zip && address.town && address.country);
  /**
   * D152 rule 5: the issuer block opens on load only when it says something the Firmenname does not.
   * An empty issuer name prints the Firmenname on the QR-bill, and an equal one is the same fact typed
   * twice, so both stay closed behind their one-line summary. A stored address alone does not open
   * it: the summary line already shows it.
   */
  const storedCreditorName = (profile.creditorName ?? '').trim();
  const [addressOpen, setAddressOpen] = useState(storedCreditorName !== '' && storedCreditorName !== (profile.name ?? '').trim());
  const [creditorName, setCreditorName] = useState(profile.creditorName ?? '');
  const [street, setStreet] = useState(address.street ?? '');
  const [buildingNo, setBuildingNo] = useState(address.buildingNo ?? '');
  const [zip, setZip] = useState(address.zip ?? '');
  const [town, setTown] = useState(address.town ?? '');
  const [country, setCountry] = useState(address.country ?? 'CH');
  const [moreOpen, setMoreOpen] = useState(false);
  const [uid, setUid] = useState(profile.uid ?? '');
  const [mwstNo, setMwstNo] = useState(profile.mwstNo ?? '');
  const [baseCurrency, setBaseCurrency] = useState(profile.baseCurrency ?? 'CHF');
  const [fiscalYearStart, setFiscalYearStart] = useState(profile.fiscalYearStart ?? '01-01');
  // D163: the Standard-Zahlungsfrist, its own part of the one save (`update_company_profile` with
  // `defaultPaymentTermsDays` alone), so a refused value never holds back the company name.
  const [terms, setTerms] = useState(termsText(profile.defaultPaymentTermsDays));
  const { month: fyMonth, day: fyDay } = splitMonthDay(fiscalYearStart);
  /**
   * Recombine the two selects into the ISO `MM-DD` the engine stores. The day is clamped to the new
   * month, so switching 31 January to February yields 28 February rather than a 31 February that
   * would only be rejected on save.
   */
  const setMonthDay = (month: number, day: number) =>
    setFiscalYearStart(`${pad2(month)}-${pad2(Math.min(day, DAYS_IN_MONTH[month - 1]))}`);

  const [errors, setErrors] = useState<FirstHourError[]>([]);

  /**
   * §H-FX: once one entry is posted, `base_currency` and `fiscal_year_start` are frozen and
   * `set_fiscal_config` answers `needs_empty_ledger`. The engine reports that same predicate as
   * `ledgerLocked` (one shared helper, so the read and the write cannot disagree), and the form
   * prevents AT the control rather than letting the operator type a change and be rejected on save.
   * The legal form is deliberately NOT locked: it is neither currency- nor period-bearing.
   */
  const locked = profile.ledgerLocked === true;
  const lockNoteId = locked ? ids.lockNote : undefined;

  // THE PADLOCKS (A24, F5): the identity, fiscal and creditor writes are `manage_settings`; the MWST
  // capture is `manage_vat_config`. Without the first the save affordance is absent (and the save
  // guards the Enter key); without the second the MWST choice is not offered at all, so a control
  // never shows and then refuses.
  const canManageVat = useCan(CAP.manageVatConfig);
  const offerVat = vatUnset && canManageVat;

  const errorFor = (field: FirstHourError['field']) => errors.find((e) => e.field === field);
  const addressTouched = [street, buildingNo, zip, town].some((v) => v.trim().length > 0);
  const addressMissing = !hasStoredAddress && !addressTouched;

  const identityDirty = name !== baseline.name || legalForm !== baseline.legalForm || uid !== baseline.uid || mwstNo !== baseline.mwstNo;
  const fiscalDirty = !locked && (baseCurrency !== baseline.baseCurrency || fiscalYearStart !== baseline.fiscalYearStart);
  // A1: the capture is dirty only for a real answer (picked, or a pre-selected registered method), and
  // never for Saldo, which `/vat` completes with its rates.
  const vatAnswered = vatChoice !== 'saldo' && (vatPicked !== null || vatChoice !== 'none');
  const vatDirty = canManageVat && ((offerVat && !vatDone && vatAnswered) || seedPending);
  const termsDirty = terms.trim() !== baseline.terms;
  const creditorDirty =
    iban !== baseline.iban ||
    creditorName !== baseline.creditorName ||
    street !== baseline.street ||
    buildingNo !== baseline.buildingNo ||
    zip !== baseline.zip ||
    town !== baseline.town ||
    country !== baseline.country;

  async function save(): Promise<PartKey[]> {
    const failures: FirstHourError[] = [];
    const failed: PartKey[] = [];
    let next = baseline;
    let landed = false;
    const run = async (verb: string, input: Record<string, unknown>): Promise<boolean> => {
      const resp: RestResponse = await client.call(verb, input);
      if (isErr(resp.body)) {
        failures.push(fieldFor(verb, resp.body));
        return false;
      }
      landed = true;
      return true;
    };

    // A blank UID or MWST-Nr is "not given", never an empty identifier: the engine format-checks
    // whatever it is handed and refuses `invalid_uid` on '' (measured on the first flow run, where the
    // legal form silently never landed because the whole verb was refused).
    // A stored value cleared to blank cannot be removed through these verbs (an omitted key keeps
    // the stored one), so its part is refused here, stays dirty, and the field says so.
    type Clearable = [FirstHourError['field'], string, string];
    const clearedFields = (pairs: Clearable[]) =>
      pairs.filter(([, draft, stored]) => stored.trim().length > 0 && draft.trim().length === 0).map(([field]) => field);
    const refuse = (fields: FirstHourError['field'][]) => fields.forEach((field) => failures.push({ field, err: CANNOT_CLEAR }));
    const identityCleared = clearedFields([['uid', uid, baseline.uid], ['mwstNo', mwstNo, baseline.mwstNo]]);
    const creditorCleared = clearedFields([['iban', iban, baseline.iban], ['creditorName', creditorName, baseline.creditorName]]);

    // A cleared UID or MWST-Nr holds back only ITSELF: it is refused and named as its own part
    // ("Nicht gespeichert: UID"), while the rest of the identity (a rename, the legal form) is still
    // written. The payload omits a blank key anyway, so the engine keeps the stored value, and the
    // cleared field's baseline stays put, so it stays dirty until it is filled again.
    refuse(identityCleared);
    for (const field of identityCleared) failed.push(field === 'uid' ? 'uid' : 'mwstNo');
    const uidHeld = identityCleared.includes('uid');
    const mwstNoHeld = identityCleared.includes('mwstNo');
    const identityRest =
      name !== baseline.name || legalForm !== baseline.legalForm || (!uidHeld && uid !== baseline.uid) || (!mwstNoHeld && mwstNo !== baseline.mwstNo);
    if (identityDirty && identityRest) {
      const ok = await run('update_company_profile', {
        workspaceId,
        name,
        legalForm,
        ...(uid.trim().length > 0 ? { uid: uid.trim() } : {}),
        ...(mwstNo.trim().length > 0 ? { mwstNo: mwstNo.trim() } : {}),
      });
      if (ok) next = { ...next, name, legalForm, uid: uidHeld ? baseline.uid : uid, mwstNo: mwstNoHeld ? baseline.mwstNo : mwstNo };
      else failed.push('identity');
    }
    if (fiscalDirty) {
      if (await run('set_fiscal_config', { workspaceId, baseCurrency, fiscalYearStart })) next = { ...next, baseCurrency, fiscalYearStart };
      else failed.push('fiscal');
    }
    if (vatDirty) {
      // The same two acts `/vat`'s "MWST aktivieren" performs (US-A05.1): configure, then seed the
      // default Swiss code set once. Not MWST-registered is `method:'none'`, decided, no codes.
      // A retry after a failed seed re-sends the seed only: the method is already stored.
      let vatOk = true;
      let seedNeeded = seedPending;
      if (offerVat && !vatDone && vatAnswered) {
        const registered = vatChoice !== 'none';
        const configured = await run('vat_configure', {
          workspaceId,
          method: vatChoice,
          timing: registered ? vatTiming : 'soll',
          registered,
          idempotencyKey: `profile-vat-${workspaceId}-${vatChoice}-${vatTiming}`,
        });
        if (configured) {
          setVatDone(true);
          seedNeeded = registered;
        } else vatOk = false;
      }
      if (vatOk && seedNeeded) {
        const seeded = await run('vat_seed_defaults', { workspaceId, idempotencyKey: `profile-vat-seed-${workspaceId}` });
        setSeedPending(!seeded);
        if (!seeded) vatOk = false;
      }
      if (!vatOk) failed.push('vat');
    }
    if (termsDirty) {
      // Blank clears the default (null); digits are sent as a number and range-checked by the engine
      // (0 to 365). Anything else is refused here, before a NaN could reach the wire as null and clear
      // the stored default behind a "Gespeichert".
      const typed = terms.trim();
      if (typed !== '' && !TERMS_RE.test(typed)) {
        failures.push({ field: 'terms', err: TERMS_NOT_DAYS });
        failed.push('terms');
      } else if (await run('update_company_profile', { workspaceId, defaultPaymentTermsDays: typed === '' ? null : Number(typed) })) {
        next = { ...next, terms: typed };
      } else {
        failed.push('terms');
      }
    }
    if (creditorDirty && creditorCleared.length > 0) {
      refuse(creditorCleared);
      failed.push('creditor');
    } else if (creditorDirty) {
      const ok = await run('set_creditor_profile', {
        workspaceId,
        ...(creditorName.trim().length > 0 ? { creditorName: creditorName.trim() } : {}),
        address: { street, buildingNo, zip, town, country: addressTouched ? country : '' },
        // A blank IBAN is "not given", never an empty identifier: the engine format-checks whatever
        // it is handed and refuses `invalid_iban` on '', which would block the engine-supported
        // address-first save (a full address, no IBAN yet). Omit the key when blank, exactly as the
        // creditorName above and the uid / mwstNo on `update_company_profile` do.
        ...(iban.trim().length > 0 ? { iban: iban.trim() } : {}),
      });
      if (ok) next = { ...next, iban, creditorName, street, buildingNo, zip, town, country };
      else failed.push('creditor');
    }

    setErrors(failures);
    setBaseline(next);
    // A refusal on a field inside a closed disclosure opens it: the message is never out of sight
    // (DESIGN.md: an error says what happened and where; a hidden field error is a dead end).
    if (failures.some((f) => f.field === 'address' || f.field === 'creditorName')) setAddressOpen(true);
    if (failures.some((f) => f.field === 'uid' || f.field === 'mwstNo' || f.field === 'fiscal' || f.field === 'terms')) setMoreOpen(true);
    // Re-read the facts behind the form (the stored MWST method, the address) once anything landed,
    // even on a partial failure: what did land is then shown as stored.
    if (landed) onSaved();
    return failed;
  }

  useImperativeHandle(ref, () => ({ save }));

  const generic = errorFor('generic') ?? errorFor('fiscal') ?? errorFor('vat') ?? errorFor('legalForm');
  const fieldError = (field: FirstHourError['field'], id: string): ReactNode => {
    const e = errorFor(field);
    if (e === undefined) return null;
    return (
      <p id={`${id}-err`} className="field-error" role="alert">
        <AlertGlyph className="status-glyph status-glyph-error" size={16} />
        {firstHourErrMessage(t, e)}
      </p>
    );
  };

  /** The same glyph and sentence as `fieldError`, for `Field`'s own error slot (it adds the alert role and the ids). */
  const errorContent = (field: FirstHourError['field']): ReactNode => {
    const e = errorFor(field);
    if (e === undefined) return undefined;
    return (
      <>
        <AlertGlyph className="status-glyph status-glyph-error" size={16} />
        {firstHourErrMessage(t, e)}
      </>
    );
  };

  /**
   * The issuer block's closed line: who the QR-bill names and where, from what the engine STORES
   * (the profile, re-read after every save), never from a draft: a draft can claim "wie Firmenname"
   * for a value the engine never took. "wie Firmenname" when the stored issuer name is empty (the
   * engine then prints the Firmenname) or the same as the stored Firmenname. A country other than CH
   * is named, because it is printed on the bill.
   */
  const creditorSummary = (() => {
    const storedIssuer = (profile.creditorName ?? '').trim();
    const who = storedIssuer === '' || storedIssuer === (profile.name ?? '').trim() ? t('company.creditorSummary.sameName') : storedIssuer;
    const stored = profile.creditorAddress ?? {};
    const parts = [stored.street, stored.buildingNo, stored.zip, stored.town].map((v) => (v ?? '').trim());
    const land = (stored.country ?? '').trim().toUpperCase();
    const where = parts.every((v) => v.length > 0)
      ? `${parts[0]} ${parts[1]}, ${parts[2]} ${parts[3]}${land !== '' && land !== 'CH' ? `, ${land}` : ''}`
      : parts.some((v) => v.length > 0)
        ? t('company.creditorSummary.incompleteAddress')
        : t('company.creditorSummary.noAddress');
    return t('company.creditorSummary.line', { name: who, address: where });
  })();

  return (
    <Panel title={t('company.sections.profile')} info={t('company.firstHour.lead')}>
      <div className="form-stack">
        <Field label={t('setup.name')} size="name" error={errorContent('name')}>
          <input className="field" id={ids.name} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label={t('company.legalForm.label')} size="name">
          <Select
            id={ids.legalForm}
            value={legalForm}
            onChange={(val) => setLegalForm(val)}
            options={LEGAL_FORMS.map((form) => ({ value: form, label: t(`company.legalForm.${form}`) }))}
            ariaLabel={t('company.legalForm.label')}
          />
        </Field>

        {offerVat ? (
          <div className="form-row form-row--name">
            <span className="field-label-row">
              <label htmlFor={ids.vat}>{t('company.vatMethod.label')}</label>
              <InfoTip topic={t('company.vatMethod.label')}>{t('company.firstHour.vatHint')}</InfoTip>
            </span>
            <Select
              id={ids.vat}
              value={vatChoice}
              onChange={(val) => setVatChoice(val as (typeof VAT_CHOICES)[number])}
              options={VAT_CHOICES.map((choice) => ({ value: choice, label: t(`company.vatChoice.${choice}`) }))}
              ariaLabel={t('company.vatMethod.label')}
            />
            {vatChoice === 'saldo' && (
              <Link to="/vat" className="setup-inline-link link-inline">
                {t('company.firstHour.vatSetUp')}
              </Link>
            )}
            {vatChoice === 'effektiv' && (
              <div className="setup-vat-timing">
                <label htmlFor={ids.vatTiming}>{t('company.vatTiming.label')}</label>
                <Select
                  id={ids.vatTiming}
                  value={vatTiming}
                  onChange={(val) => setVatTiming(val as 'soll' | 'ist')}
                  options={[
                    { value: 'soll', label: t('company.vatTiming.soll') },
                    { value: 'ist', label: t('company.vatTiming.ist') },
                  ]}
                  ariaLabel={t('company.vatTiming.label')}
                />
              </div>
            )}
          </div>
        ) : (
          <div className="form-row form-row--name">
            <span className="field-label-row">
              <span>{t('company.vatMethod.label')}</span>
              {/* The stored method is a fact, and changing it is `/vat`'s period-aligned change. */}
              <Link to="/vat" className="setup-inline-link link-inline">
                {vatUnset ? t('company.firstHour.vatSetUp') : t('company.firstHour.vatChange')}
              </Link>
            </span>
            <VatSummary profile={profile} />
          </div>
        )}

        <div className="form-row form-row--name">
          <span className="field-label-row">
            <label htmlFor={ids.iban}>{t('company.iban')}</label>
            <IconButton icon="info" small name={t('company.ibanHelp')} context={t('company.ibanHint')} />
          </span>
          <input
            className="field"
            id={ids.iban}
            value={iban}
            onChange={(e) => setIban(e.target.value)}
            /* Kind-neutral on purpose: the old `CH00 3000 ...` showed a QR-IID from the reserved
               30000-31999 range, which read as a demand for a QR-IBAN the field does not make. */
            placeholder="CH00 0000 0000 0000 0000 0"
            aria-invalid={errorFor('iban') !== undefined || undefined}
            aria-describedby={errorFor('iban') !== undefined ? `${ids.iban}-err` : undefined}
          />
          {fieldError('iban', ids.iban)}
        </div>

        {/* The QR-bill issuer, disclosed: needed before the first invoice renders, never before the
            IBAN saves. Closed it is one line ("Rechnungssteller: wie Firmenname · Strasse 1, PLZ Ort");
            its explanation, and the deferral while no address is stored, sit behind the (i). */}
        <section className="setup-disclosure" aria-labelledby={ids.addressRegion}>
          <div className="setup-disclosure-head">
            <h3 className="setup-disclosure-title">
              <button
                type="button"
                id={ids.addressRegion}
                className="setup-disclosure-toggle"
                aria-expanded={addressOpen}
                onClick={() => setAddressOpen((v) => !v)}
              >
                <DisclosureChevron open={addressOpen} />
                {addressOpen ? t('company.sections.creditor') : <span className="setup-disclosure-summary">{creditorSummary}</span>}
              </button>
            </h3>
            <InfoTip topic={t('company.parts.creditor')}>
              {addressMissing ? `${t('company.firstHour.addressLead')} ${t('company.firstHour.addressLater')}` : t('company.firstHour.addressLead')}
            </InfoTip>
          </div>
          {addressOpen && (
            <div className="form-stack">
              <Field label={t('company.creditorName')} size="name" error={errorContent('creditorName')}>
                <input
                  className="field"
                  id={ids.creditorName}
                  value={creditorName}
                  onChange={(e) => setCreditorName(e.target.value)}
                  placeholder={name}
                />
              </Field>
              <fieldset className="setup-address-group" aria-invalid={errorFor('address') !== undefined || undefined}>
                <legend>{t('company.address.label')}</legend>
                <div className="form-line">
                  <Field label={t('company.address.street')} size="name">
                    <input className="field" id={ids.street} value={street} onChange={(e) => setStreet(e.target.value)} />
                  </Field>
                  <Field label={t('company.address.buildingNo')} size="code">
                    <input className="field" id={ids.buildingNo} value={buildingNo} onChange={(e) => setBuildingNo(e.target.value)} />
                  </Field>
                </div>
                <div className="form-line">
                  <Field label={t('company.address.zip')} size="code">
                    <input className="field" id={ids.zip} value={zip} onChange={(e) => setZip(e.target.value)} />
                  </Field>
                  <Field label={t('company.address.town')} size="short">
                    <input className="field" id={ids.town} value={town} onChange={(e) => setTown(e.target.value)} />
                  </Field>
                  <Field label={t('company.address.country')} size="code">
                    <input className="field" id={ids.country} value={country} onChange={(e) => setCountry(e.target.value)} />
                  </Field>
                </div>
                {fieldError('address', ids.street)}
              </fieldset>
            </div>
          )}
        </section>

        {/* Read-once facts: the UID and MWST number, and the currency and fiscal year that are pre-set
            (CHF, 01.01.) and frozen after the first posting. */}
        <section className="setup-disclosure" aria-labelledby={ids.moreRegion}>
          <h3 className="setup-disclosure-title">
            <button
              type="button"
              id={ids.moreRegion}
              className="setup-disclosure-toggle"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              <DisclosureChevron open={moreOpen} />
              {t('company.sections.more')}
            </button>
          </h3>
          {moreOpen && (
            <div className="form-stack">
              <div className="form-line">
                <Field label={t('company.uid')} size="short" error={errorContent('uid')}>
                  <input
                    className="field"
                    id={ids.uid}
                    value={uid}
                    onChange={(e) => setUid(e.target.value)}
                    placeholder="CHE-000.000.000"
                  />
                </Field>
                <Field label={t('company.mwstNo')} size="short" error={errorContent('mwstNo')}>
                  <input
                    className="field"
                    id={ids.mwstNo}
                    value={mwstNo}
                    onChange={(e) => setMwstNo(e.target.value)}
                    placeholder="CHE-000.000.000 MWST"
                  />
                </Field>
              </div>
              <div className="form-line">
              <div className="form-row form-row--code">
                <span className="field-label-row">
                  <label htmlFor={ids.terms}>{t('company.terms.label')}</label>
                  <InfoTip topic={t('company.terms.label')}>{t('company.terms.info')}</InfoTip>
                </span>
                <input
                  className="field t-num"
                  id={ids.terms}
                  inputMode="numeric"
                  value={terms}
                  onChange={(e) => setTerms(e.target.value)}
                  placeholder={t('company.terms.placeholder')}
                  aria-invalid={errorFor('terms') !== undefined || undefined}
                  aria-describedby={errorFor('terms') !== undefined ? `${ids.terms}-err` : undefined}
                />
                {fieldError('terms', ids.terms)}
              </div>
              <Field label={t('company.baseCurrency')} size="code">
                <input
                  className="field"
                  id={ids.currency}
                  value={baseCurrency}
                  onChange={(e) => setBaseCurrency(e.target.value)}
                  disabled={locked}
                  aria-describedby={lockNoteId}
                />
              </Field>
              </div>
              {/*
                D15/C1: a real picker, never a text box whose placeholder silently demands a format.
                There is no native control for a recurring month-and-day, so a closed pair of selects
                is the honest equivalent: it makes a malformed value unrepresentable. The wire format
                stays ISO `MM-DD`.
              */}
              <div className="form-row form-row--short">
                <label htmlFor={ids.fyStart}>{t('company.fiscalYearStart')}</label>
                <div className="setup-fy-start">
                  <Select
                    id={ids.fyStart}
                    value={pad2(fyMonth)}
                    onChange={(val) => setMonthDay(Number(val), fyDay)}
                    options={monthNames(locale).map((label, i) => ({ value: pad2(i + 1), label }))}
                    disabled={locked}
                    describedBy={lockNoteId}
                    ariaLabel={t('company.fiscalYearStartMonth')}
                  />
                  <Select
                    value={pad2(fyDay)}
                    onChange={(val) => setMonthDay(fyMonth, Number(val))}
                    options={Array.from({ length: DAYS_IN_MONTH[fyMonth - 1] }, (_, i) => ({
                      value: pad2(i + 1),
                      label: String(i + 1),
                    }))}
                    disabled={locked}
                    describedBy={lockNoteId}
                    ariaLabel={t('company.fiscalYearStartDay')}
                  />
                </div>
              </div>
              {locked && (
                <p id={ids.lockNote} className="lock-note">
                  <LockGlyph className="lock-note-glyph" size={14} />
                  {t('company.locked.note')}
                </p>
              )}
              {fieldError('fiscal', ids.fyStart)}
            </div>
          )}
        </section>

        {/* A refusal with no field of its own (an unknown code, the MWST capture, a legal form the
            engine does not know, a fiscal refusal while its disclosure is closed) is said here, at the
            foot of the part it belongs to. The header line names the part; this says why. */}
        {generic !== undefined && (generic.field !== 'fiscal' || !moreOpen) && (
          <p className="status-line status-error" role="alert">
            <AlertGlyph className="status-glyph status-glyph-error" size={16} />
            {firstHourErrMessage(t, generic)}
          </p>
        )}
      </div>
    </Panel>
  );
}

/**
 * A32, the eBill section (spec §6). The Biller-ID field with inline validation, the enrollment
 * explainer behind the (i) (enrollment happens with a certified network partner, NOT in TILL: there
 * is no "enroll" button because there is nothing local it could truthfully do), and the connector
 * state as a one-line read-only fact. The field write is `set_ebill_config` (`manage_settings`); it
 * has no button of its own: the page's one Speichern writes it, and only when the ID changed.
 */
function EbillConfig({ workspaceId, ref }: { workspaceId: string; ref: Ref<PartHandle> }) {
  const t = useT();
  const client = useClient();
  const ids = { pid: useId(), hint: useId() };
  const [billerPid, setBillerPid] = useState('');
  const [stored, setStored] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  const invalidPid = error?.error === 'invalid_biller_pid';

  useEffect(() => {
    let live = true;
    async function run() {
      const { body } = await client.call('get_ebill_config', { workspaceId });
      if (!live) return;
      if (!isErr(body)) {
        const config = (body as Record<string, unknown>).config as { billerPid?: string } | null;
        if (config?.billerPid) {
          setBillerPid(config.billerPid);
          setStored(config.billerPid);
        }
      }
      setLoaded(true);
    }
    void run();
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  useImperativeHandle(ref, () => ({
    save: async (): Promise<PartKey[]> => {
      // Not loaded yet, or unchanged: nothing of this part is dirty, so nothing is written.
      if (!loaded || billerPid === stored) return [];
      const resp: RestResponse = await client.call('set_ebill_config', { workspaceId, billerPid });
      if (isErr(resp.body)) {
        setError(resp.body);
        return ['ebill'];
      }
      setError(null);
      setStored(billerPid);
      return [];
    },
  }));

  return (
    <Panel title={t('ebillConfig.title')} info={t('ebillConfig.enrollmentExplainer')}>
      <p className="setup-link-line">
        <a className="link-inline" href="https://www.ebill.ch/en/home/business/network-partners-at-a-glance.html" target="_blank" rel="noopener noreferrer">
          {t('ebillConfig.partnerListLink')}
        </a>
      </p>
      <div className="form-stack">
        <div className="form-row form-row--name">
          <label htmlFor={ids.pid}>{t('ebillConfig.billerPid')}</label>
          <input
            className="field"
            id={ids.pid}
            value={billerPid}
            onChange={(e) => setBillerPid(e.target.value)}
            placeholder="41XXXXXXXXXXXXXXX"
            aria-invalid={invalidPid || undefined}
            aria-describedby={invalidPid ? ids.hint : undefined}
            disabled={!loaded}
          />
          {invalidPid && (
            <p id={ids.hint} className="field-hint" role="alert">
              {t('ebillConfig.invalidBillerPid')}
            </p>
          )}
        </div>
        <p className="setup-state-line">
          <span>{t('ebillConfig.connectorAbsent')}</span>
          <InfoTip topic={t('ebillConfig.connectorTopic')}>{t('ebillConfig.connectorAbsentDetail')}</InfoTip>
        </p>
        {error !== null && !invalidPid && (
          <p className="status-line status-error" role="alert">
            <AlertGlyph className="status-glyph status-glyph-error" size={16} />
            {fieldErrMessage(t, error)}
          </p>
        )}
      </div>
    </Panel>
  );
}

/**
 * The disclosure's drawn chevron (K-22: no text triangles), pointing right while closed and down
 * while open. Decorative: the toggle's aria-expanded carries the state.
 */
function DisclosureChevron({ open }: { open: boolean }) {
  return open ? (
    <ChevronDownGlyph className="setup-disclosure-chevron" size={16} aria-hidden="true" />
  ) : (
    <ChevronRightGlyph className="setup-disclosure-chevron" size={16} aria-hidden="true" />
  );
}

/**
 * Read-only MWST method + timing, reflecting stored values (editing lives in the VAT surface). Plain
 * dim facts, never pills (K-22); `.setup-badge` stays only as the hook the VAT settings flow reads.
 */
function VatSummary({ profile }: { profile: Profile }) {
  const t = useT();
  /*
   * `== null` catches BOTH null and undefined, deliberately. The engine stores these columns as
   * SQLite NULL on a workspace whose VAT is not configured yet, and `getCompanyProfile` passes that
   * through as `null`, not `undefined`. Guarding only `undefined` let a fresh workspace build the
   * key `company.vatMethod.null`, which does not exist, so the badge rendered a missing translation
   * on exactly the screen a new user sees first. Found by opening the app, not by a test: every
   * fixture had VAT configured.
   */
  if (profile.vatMethod == null) return null;
  const method = t(`company.vatMethod.${profile.vatMethod}`);
  const showTiming = profile.vatMethod !== 'none' && profile.vatAccounting != null;
  return (
    <div className="setup-vat-summary">
      <span className="setup-badge">{`${t('company.vatMethod.label')}: ${method}`}</span>
      {showTiming && (
        <span className="setup-badge">
          {`${t('company.vatTiming.label')}: ${t(`company.vatTiming.${profile.vatAccounting}`)}`}
        </span>
      )}
    </div>
  );
}

/**
 * Custom fields defined on `entity_kind='workspace'` (spec §6b). D152 rule 2: the panel exists only
 * when there are fields to show. With none it renders nothing at all, rather than a panel saying the
 * feature is not there yet.
 */
function CustomFields({ profile }: { profile: Profile }) {
  const t = useT();
  const fields = profile.customFields ?? [];
  const headingId = useId();
  if (fields.length === 0) return null;
  return (
    <section className="setup-panel" aria-labelledby={headingId}>
      <h2 id={headingId} className="setup-panel-title">
        {t('company.customFields.title')}
      </h2>
      <dl className="setup-custom-fields">
        {fields.map((f) => (
          <div key={f.key} className="setup-custom-field-row">
            <dt>{f.label}</dt>
            <dd>{f.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/**
 * The loaded face's workspace management block (D24, variant B): the "Arbeitsbereiche" panel plus
 * the disclosed create form. The panel's footer button does not build a second create form; it
 * discloses the surface's ONE CreateWorkspaceForm below the panel and scrolls it into view.
 */
function WorkspacesSection({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const [createOpen, setCreateOpen] = useState(false);
  const formHostRef = useRef<HTMLDivElement | null>(null);
  const headingId = useId();

  // Scroll AFTER the form exists in the DOM. Optional call: jsdom has no scrollIntoView.
  useEffect(() => {
    if (createOpen) formHostRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }, [createOpen]);

  return (
    <>
      <WorkspacesPanel activeId={workspaceId} onNewWorkspace={() => setCreateOpen(true)} />
      {createOpen && (
        <div ref={formHostRef}>
          <section className="setup-panel" aria-labelledby={headingId}>
            <h2 id={headingId} className="setup-panel-title">
              {t('setup.title')}
            </h2>
            <CreateWorkspaceForm framed={false} submitVariant="secondary" seat="onboard_client" onCancel={() => setCreateOpen(false)} />
          </section>
        </div>
      )}
    </>
  );
}

/**
 * The loaded body. The first-hour panel and the eBill panel are ONE form: the surface header's one
 * Speichern submits it (by the `form` attribute, so the button can sit in the sticky header where the
 * design law puts the primary action), and the submit asks each part to write what is dirty. The
 * Arbeitsbereiche block stays outside the form, because it carries the create form of its own.
 */
function ProfileBody({
  workspaceId,
  profile,
  onSaved,
  formId,
  onSaveState,
}: {
  workspaceId: string;
  profile: Profile;
  onSaved: () => void;
  formId: string;
  onSaveState: (state: SaveState) => void;
}) {
  const canManageSettings = useCan(CAP.manageSettings);
  const firstHour = useRef<PartHandle | null>(null);
  const ebill = useRef<PartHandle | null>(null);
  const inFlight = useRef(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    // The padlock guards the Enter key too: without `manage_settings` there is no Speichern, and a
    // field's implicit submit must not write either.
    if (!canManageSettings || inFlight.current) return;
    inFlight.current = true;
    onSaveState({ kind: 'saving' });
    const failed = [...((await firstHour.current?.save()) ?? []), ...((await ebill.current?.save()) ?? [])];
    inFlight.current = false;
    onSaveState(failed.length === 0 ? { kind: 'saved' } : { kind: 'failed', parts: failed });
  }

  return (
    <>
      <form id={formId} className="setup-form" onSubmit={onSubmit} noValidate>
        <FirstHourPanel ref={firstHour} workspaceId={workspaceId} profile={profile} onSaved={onSaved} />
        <EbillConfig ref={ebill} workspaceId={workspaceId} />
      </form>
      <CustomFields profile={profile} />
      <WorkspacesSection workspaceId={workspaceId} />
    </>
  );
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'error'; error: Err }
  | { kind: 'denied' }
  | { kind: 'ready'; profile: Profile };

function ProfileLoader({ workspaceId }: { workspaceId: string }) {
  const client = useClient();
  const t = useT();
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [saveState, setSaveState] = useState<SaveState>({ kind: 'idle' });
  const formId = useId();
  const canManageSettings = useCan(CAP.manageSettings);

  /**
   * `quiet` re-reads the profile WITHOUT passing through the loading state: after a save the panel
   * keeps its instance (the header's "Gespeichert" line and the operator's cursor stay put) while the facts
   * behind it (the stored MWST method, the address) refresh. The first read and a retry still show
   * the skeleton, because there is nothing on screen yet to keep.
   */
  const load = useCallback(async (quiet = false) => {
    if (!quiet) setState({ kind: 'loading' });
    const resp = await client.call('get_company_profile', { workspaceId });
    if (isErr(resp.body)) {
      setState(isDenied(resp.body) ? { kind: 'denied' } : { kind: 'error', error: resp.body });
      return;
    }
    // `get_company_profile` answers `{ok: true, profile: {...}}`, so the payload is one level down.
    // Reading `resp.body` as the profile put the WRAPPER in this slot: every field then missed and
    // fell back to its default, and the form rendered blank against a workspace that had data. The
    // `as unknown as Profile` cast is what let that compile, so it is gone rather than re-pointed.
    const { profile } = resp.body as { profile?: Profile };
    setState({ kind: 'ready', profile: profile ?? {} });
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (state.kind === 'denied') {
    return (
      <section className="setup-surface">
        <PermissionDenied />
      </section>
    );
  }
  if (state.kind === 'error') {
    return (
      <section className="setup-surface">
        <ErrorBanner error={state.error} context="read" onRetry={() => void load()} />
      </section>
    );
  }
  // Loading and ready share one persistent section + heading, so the h1 node never detaches on the
  // load -> ready swap (only the body below it changes). The page's ONE Speichern sits in the header's
  // action slot (DESIGN.md "Primary action where the eye expects"), sticky with it, and appears once
  // there is a form to submit; without `manage_settings` it is absent, never shown and then refused.
  const actions =
    state.kind === 'ready' && canManageSettings ? (
      <>
        <SaveSummary state={saveState} />
        <button type="submit" form={formId} className="btn btn--primary" disabled={saveState.kind === 'saving'}>
          {t('company.save')}
        </button>
      </>
    ) : undefined;
  return (
    <section className="setup-surface" aria-labelledby="company-title">
      <SurfaceHeader title={t('company.title')} titleId="company-title" help={<SurfaceHelp surface="Setup" />} actions={actions} />
      {state.kind === 'loading' ? (
        <div className="setup-panel">
          <Skeleton rows={6} height={24} />
        </div>
      ) : (
        <ProfileBody
          workspaceId={workspaceId}
          profile={state.profile}
          onSaved={() => void load(true)}
          formId={formId}
          onSaveState={setSaveState}
        />
      )}
    </section>
  );
}

/**
 * F-09 (J1.5 ideal step 1): the NEW-MANDATE face, reached from the switcher's "Neuer Arbeitsbereich"
 * (`/setup?new=1`) while books already exist. It is the create form and nothing else: the current
 * mandate's profile is not on the page, so nothing typed here can edit the existing company (the
 * J1.5 measurement typed the new client's name into Seeblick's focused name field). The roster stays
 * below it, as on the no-workspace face, because that is where the existing books are re-opened.
 */
function NewWorkspaceFace({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const navigate = useNavigate();
  const titleId = useId();
  const formHostRef = useRef<HTMLDivElement | null>(null);
  // The roster's own "Neuer Arbeitsbereich" is THIS form: it brings the name field back into view
  // and focus rather than disclosing a second form.
  const focusForm = () => {
    const input = formHostRef.current?.querySelector('input');
    input?.focus();
    input?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  };
  return (
    <section className="setup-surface" aria-labelledby={titleId}>
      <SurfaceHeader
        title={t('setup.newTitle')}
        titleId={titleId}
        help={<SurfaceHelp surface="Setup" />}
        actions={<IconButton icon="info" context={t('setup.newHint')} />}
      />
      <div ref={formHostRef}>
        <CreateWorkspaceForm seat="onboard_client" onCancel={() => navigate('/setup', { replace: true })} />
      </div>
      <WorkspacesPanel activeId={workspaceId} onlyWhenPopulated onNewWorkspace={focusForm} />
    </section>
  );
}

/** The surface entry point: routes between the empty (create) face, the new-mandate face and the loaded profile face. */
export function CompanyProfile() {
  const workspaceId = useWorkspaceId();
  const [params] = useSearchParams();
  if (workspaceId === null || workspaceId === '') return <CreateWorkspace />;
  if (params.get('new') === '1') return <NewWorkspaceFace workspaceId={workspaceId} />;
  return <ProfileLoader workspaceId={workspaceId} />;
}
