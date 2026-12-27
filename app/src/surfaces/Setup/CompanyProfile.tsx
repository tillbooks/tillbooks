/**
 * Setup / CompanyProfile (spec A00 section 6): three faces of one address.
 *  - no company yet: one call to action that opens the create form (`create_workspace`), and the companies the engine
 *    already knows;
 *  - `?new=1`: one more company beside the existing ones (`onboard_client`);
 *  - otherwise the profile of the open company, `./profile/ProfilePage` (owner pick of 23.12.2026, C «Pro Kanal»).
 */
import { useId, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { useWorkspace, useWorkspaceId } from '../../app/workspace';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { EmptyState, ErrorBanner } from '../../components/states';
import { AlertGlyph } from '../../components/states/glyphs';
import { PageExplain } from '../../components/PageExplain';
import { useT } from '../../i18n';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { ProfilePage } from './profile/ProfilePage';
import { LEGAL_FORMS } from './profile/model';
import { WorkspacesPanel } from './Workspaces';
import './Setup.css';

/**
 * The legal form a company name already states. "Mara Design GmbH" is a GmbH and "Bergblick AG" an
 * AG; anything else defaults to the Einzelfirma the engine also defaults to. A DEFAULT, never a
 * decision taken away: the select stays on the panel and the stored value always wins over the guess.
 */
export function legalFormFromName(name: string): (typeof LEGAL_FORMS)[number] {
  if (/\bGmbH\s*$/i.test(name.trim())) return 'gmbh';
  if (/\bAG\s*$/.test(name.trim())) return 'ag';
  // The engine's `formOfFirstWord` (`src/core/setup/bootstrap.ts`): a first word standing alone, nothing wider.
  const stated = /\b(gmbh|ag)\s*$/i.test(name) ? undefined : /^\s*(verein|genossenschaft|stiftung)(?=\s|$)/i.exec(name)?.[1]?.toLowerCase();
  return LEGAL_FORMS.find((form) => form === stated) ?? 'einzelfirma';
}

/** The ONE create form (`create_workspace`, or `onboard_client` beside existing books), shared by both create faces. */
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
      <Field label={t('company.legalForm.label')} explain="legalForm">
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
        actions={<PageExplain of="newCompany" size="normal" />}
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
  return <ProfilePage />;
}
