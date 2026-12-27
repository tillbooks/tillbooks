/**
 * The create/edit dialog for one project (B00 §6): name, client contact, editable code (auto when
 * blank), currency + budget in that currency, budget hours, dates, and the parent picker for a
 * sub-project. Engine rejections land inline under the field they name (`code_taken`,
 * `invalid_dates`, `needs_fx_rate`), never a raw code.
 *
 * The money input takes a decimal string and converts to integer Rappen in `parseAmountToMinor`
 * (P2); no float ever reaches the wire. The currency options are the three the setup enum admits
 * for a workspace base currency; the engine itself accepts any ISO code, so this narrower offer can
 * only under-offer, never produce a rejection.
 *
 * ## BUILT ON THE SHARED Modal PRIMITIVE (D118 B2, 2026-08-23)
 *
 * The centred overlay, its scrim, the focus trap (Tab cannot walk out to the list behind the scrim),
 * Escape-to-close and focus-restore are all the shared `Modal`'s now. This component owns only the
 * form; the dialog title, its `aria-labelledby` wiring and the action foot come from the primitive.
 * The Save control lives in the Modal foot yet stays a real submit for the form in the body (wired by
 * the `form` attribute), so Enter in a field still submits.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { isErr } from '../../lib/client';
import { useT, formatMoney } from '../../i18n';
import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { DateField } from '../../components/DateField';
import { focusFirstInvalid } from '../../components/useFocusTrap';
import { ErrorBanner } from '../../components/states';
import type { Err } from '../../lib/client';
import { BILLING_METHODS, idemKey, parseAmountToMinor, parseHours } from './model';
import type { BillingMethod, ContactOption, Project } from './model';
import { PROJECT_SETTING_DEFAULTS, shows } from './projectSettings';
import type { ProjectSettings, ShownGroups } from './projectSettings';
import { useNewOwnFields } from '../Customization/NewOwnFields';
import { ConfirmDialog } from '../Accounts/ConfirmDialog';

const CURRENCY_OPTIONS = ['CHF', 'EUR', 'USD'] as const;

export interface ProjectEditorProps {
  workspaceId: string;
  mode: 'create' | 'edit';
  project?: Project | undefined;
  contacts: readonly ContactOption[];
  /** Every project that may serve as a parent (the surface excludes the project itself). */
  parentOptions: readonly Project[];
  baseCurrency: string;
  /** D239: the project settings and the `project` form groups this workspace shows. */
  settings?: ProjectSettings;
  groups?: ShownGroups;
  /** D239 pj-proj-manager: the seated members a project may name as responsible. */
  members?: readonly { userId: string; name: string }[];
  onClose: () => void;
  onSaved: () => void;
}

export function ProjectEditor({
  workspaceId,
  mode,
  project,
  contacts,
  parentOptions,
  baseCurrency,
  settings = PROJECT_SETTING_DEFAULTS,
  groups = null,
  members = [],
  onClose,
  onSaved,
}: ProjectEditorProps) {
  const t = useT();
  const client = useClient();
  // A stable id so the Save button in the Modal foot can target this form across the body boundary.
  const formId = useId();

  const kept = useKeptForm(workspaceId, 'projects.new', { on: mode === 'create', onAct: () => setError(null) });
  const [name, setName] = useKept(kept, 'name', project?.name ?? '');
  const [contactId, setContactId] = useKept(kept, 'contactId', project?.contactId ?? contacts[0]?.id ?? '', { beside: 'anew' });
  const [code, setCode] = useKept(kept, 'code', project?.code ?? '');
  const [currency, setCurrency] = useKept(kept, 'currency', project?.currency ?? baseCurrency, { beside: 'anew' });
  const [budget, setBudget] = useKept(kept, 'budget', project !== undefined ? (project.budgetMinor / 100).toFixed(2) : '');
  const [budgetHours, setBudgetHours] = useKept(kept, 'budgetHours', project !== undefined && project.budgetHours > 0 ? String(project.budgetHours).replace('.', ',') : '');
  const [startsOn, setStartsOn] = useKept(kept, 'startsOn', project?.startsOn ?? '');
  const [endsOn, setEndsOn] = useKept(kept, 'endsOn', project?.endsOn ?? '');
  const [parentId, setParentId] = useKept(kept, 'parentId', project?.parentId ?? '');
  const [fxRate, setFxRate] = useKept(kept, 'fxRate', '');
  // D239 (B00): the record fields.
  const [billingMethod, setBillingMethod] = useKept<BillingMethod>(kept, 'billingMethod', project?.billingMethod ?? settings.defaultBillingMethod, { beside: 'anew' });
  const [fixedFee, setFixedFee] = useKept(kept, 'fixedFee', project?.fixedFeeMinor != null ? (project.fixedFeeMinor / 100).toFixed(2) : '');
  const [kind, setKind] = useKept<'client' | 'internal'>(kept, 'kind', project?.kind ?? 'client');
  const [managerUserId, setManagerUserId] = useKept(kept, 'managerUserId', project?.managerUserId ?? '');
  const [description, setDescription] = useKept(kept, 'description', project?.description ?? '');
  const [customerReference, setCustomerReference] = useKept(kept, 'customerReference', project?.customerReference ?? '');
  // A stored project shows and changes its own fields where it stands open, each with a click.
  const own = useNewOwnFields(workspaceId, 'project', kept, 'name', mode === 'create');
  const formRef = useRef<HTMLFormElement>(null);
  const [invalidTick, setInvalidTick] = useState(0);
  useEffect(() => {
    if (invalidTick > 0 && formRef.current !== null) focusFirstInvalid(formRef.current);
  }, [invalidTick]);
  const [askClientChange, setAskClientChange] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [saving, setSaving] = useState(false);

  // What was typed into a new project shows and is sent, also when its group is off or was not read.
  const on = (group: Parameters<typeof shows>[1], held: string) => shows(groups, group) || (mode === 'create' && kept.stands(group, held !== ''));
  const nonBase = currency !== baseCurrency;

  const budgetPreview = useMemo(() => {
    const minor = parseAmountToMinor(budget);
    return minor === null ? null : formatMoney(minor, currency);
  }, [budget, currency]);

  async function save(confirmClientChange = false) {
    setFieldError(null);
    setError(null);

    const budgetMinor = budget.trim() === '' ? 0 : parseAmountToMinor(budget);
    if (budgetMinor === null) return setFieldError(t('project.editor.invalidBudget'));
    const hours = parseHours(budgetHours);
    if (hours === null) return setFieldError(t('project.editor.invalidHours'));
    const effectiveMethod: BillingMethod = kind === 'internal' ? 'none' : billingMethod;
    const feeMinor = effectiveMethod === 'fixed' ? (fixedFee.trim() === '' ? 0 : parseAmountToMinor(fixedFee)) : null;
    if (effectiveMethod === 'fixed' && feeMinor === null) return setFieldError(t('project.editor.invalidBudget'));
    if (!own.ready()) return setInvalidTick((n) => n + 1);

    setSaving(true);
    const shared = {
      ...(code.trim() !== '' ? { code: code.trim() } : {}),
      ...(startsOn !== '' ? { startsOn } : { startsOn: null }),
      ...(endsOn !== '' ? { endsOn } : { endsOn: null }),
      budgetMinor,
      budgetHours: hours,
      currency,
      ...(nonBase && fxRate.trim() !== '' ? { fxRate: fxRate.trim() } : {}),
      kind,
      billingMethod: effectiveMethod,
      fixedFeeMinor: feeMinor,
      ...(on('team', managerUserId) ? { managerUserId: managerUserId === '' ? null : managerUserId } : {}),
      ...(on('customer', customerReference) ? { customerReference: customerReference.trim() === '' ? null : customerReference.trim() } : {}),
      ...(on('more', kind === 'internal' ? kind : description) ? { description: description.trim() === '' ? null : description.trim() } : {}),
    };
    const resp =
      mode === 'create'
        ? await client.call('project_create', {
            idempotencyKey: kept.key(),
            workspaceId,
            name: name.trim(),
            contactId,
            ...(parentId !== '' ? { parentId } : {}),
            // A create takes the dates as plain optionals, never null.
            ...Object.fromEntries(Object.entries(shared).filter(([, v]) => v !== null)),
            ...own.send(),
          })
        : await client.call('project_update', {
            workspaceId,
            projectId: (project as Project).id,
            patch: {
              name: name.trim(),
              contactId,
              parentId: parentId === '' ? null : parentId,
              ...shared,
            },
            ...(confirmClientChange ? { confirmClientChange: true } : {}),
            idempotencyKey: idemKey('proj-edit'),
          });
    setSaving(false);
    if (isErr(resp.body)) {
      // D239 pj-proj-billed-change: hours are billed, so a client change is confirmed first.
      if (resp.body.error === 'client_change_needs_confirm') {
        setAskClientChange(true);
        return;
      }
      if (own.refused(resp.body)) setInvalidTick((n) => n + 1);
      else setError(resp.body);
      return;
    }
    onSaved();
    onClose();
  }

  const footer = (
    <>
      <button type="button" className="btn btn--secondary" onClick={onClose}>
        {t('project.editor.cancel')}
      </button>
      <button type="submit" form={formId} className="btn btn--secondary" disabled={saving || contacts.length === 0}>
        {t('project.editor.save')}
      </button>
    </>
  );

  return (
    <Modal
      open
      onClose={onClose}
      title={t(mode === 'create' ? 'project.editor.createTitle' : 'project.editor.editTitle')}
      closeLabel={t('project.editor.cancel')}
      footer={footer}
      {...(mode === 'create' ? { kept } : {})}
    >
      <form
        ref={formRef}
        id={formId}
        className="projects-editor-form form-stack"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <Field label={t('project.editor.name')}>
          <input className="field" type="text" value={name} onChange={(e) => setName(e.target.value)} required />
        </Field>

        {own.belowName}

        <Field label={t('project.editor.contact')}>
          {contacts.length === 0 ? (
            // No dead end (DESIGN.md Interaction, spec B00 §6): the empty picker deep-links to
            // C00 to create the first contact instead of stranding the operator on a disabled form.
            <span className="projects-hint">
              {t('project.editor.contactEmptyHint')}{' '}
              <Link className="projects-inline-link link-inline" to="/contacts">
                {t('project.editor.contactCreate')}
              </Link>
            </span>
          ) : (
            <Select
              value={contactId}
              onChange={(val) => setContactId(val)}
              options={contacts.map((c) => ({ value: c.id, label: c.name }))}
              ariaLabel={t('project.editor.contact')}
            />
          )}
        </Field>

        <Field label={t('project.editor.code')} size="short">
          <input
            className="field"
            type="text"
            value={code}
            placeholder={mode === 'create' ? t('project.editor.codePlaceholder') : undefined}
            onChange={(e) => setCode(e.target.value)}
          />
        </Field>

        {on('billing', billingMethod === settings.defaultBillingMethod ? fixedFee : billingMethod) && (
          <div className="projects-field-row form-line">
            <Field label={t('project.editor.billingMethod')}>
              <Select
                value={kind === 'internal' ? 'none' : billingMethod}
                onChange={(val) => setBillingMethod(val as BillingMethod)}
                options={BILLING_METHODS.filter((m) => kind !== 'internal' || m === 'none').map((m) => ({ value: m, label: t(`project.billing.${m}`) }))}
                ariaLabel={t('project.editor.billingMethod')}
              />
            </Field>
            {billingMethod === 'fixed' && kind !== 'internal' && (
              <Field label={t('project.editor.fixedFee', { currency })} size="amount">
                <input className="field" type="text" inputMode="decimal" value={fixedFee} onChange={(e) => setFixedFee(e.target.value)} />
              </Field>
            )}
          </div>
        )}

        <div className="projects-field-row form-line">
          <Field label={t('project.editor.currency')} size="code">
            <Select
              value={currency}
              onChange={(val) => setCurrency(val)}
              options={CURRENCY_OPTIONS.map((c) => ({ value: c, label: c }))}
              ariaLabel={t('project.editor.currency')}
            />
          </Field>
          <Field
            label={t('project.editor.budget', { currency })}
            size="amount"
            hint={budgetPreview === null || budgetPreview === '' ? undefined : budgetPreview}
          >
            <input
              className="field"
              type="text"
              inputMode="decimal"
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
            />
          </Field>
          <Field label={t('project.editor.budgetHours')} size="code">
            <input className="field" type="text" inputMode="decimal" value={budgetHours} onChange={(e) => setBudgetHours(e.target.value)} />
          </Field>
        </div>

        {nonBase && (
          <Field label={t('project.editor.fxRate', { base: baseCurrency })} explain="projectRate" size="amount">
            <input className="field" type="text" inputMode="decimal" value={fxRate} onChange={(e) => setFxRate(e.target.value)} />
          </Field>
        )}

        <div className="projects-field-row form-line">
          <Field label={t('project.editor.startsOn')} size="date">
            <DateField value={startsOn === '' ? null : startsOn} onChange={(iso) => setStartsOn(iso ?? '')} ariaLabel={t('project.editor.startsOn')} />
          </Field>
          <Field label={t('project.editor.endsOn')} size="date">
            <DateField value={endsOn === '' ? null : endsOn} onChange={(iso) => setEndsOn(iso ?? '')} ariaLabel={t('project.editor.endsOn')} />
          </Field>
        </div>

        {on('team', managerUserId) && (
          <Field label={t('project.editor.manager')}>
            <Select
              value={managerUserId}
              onChange={(val) => setManagerUserId(val)}
              options={[{ value: '', label: t('project.editor.managerNone') }, ...members.map((m) => ({ value: m.userId, label: m.name }))]}
              ariaLabel={t('project.editor.manager')}
            />
          </Field>
        )}

        {on('customer', customerReference) && (
          <Field label={t('project.editor.customerReference')} size="short">
            <input className="field" type="text" value={customerReference} onChange={(e) => setCustomerReference(e.target.value)} />
          </Field>
        )}

        {on('more', kind === 'internal' ? kind : description) && (
          <>
            <Field label={t('project.editor.kind')}>
              <Select
                value={kind}
                onChange={(val) => setKind(val as 'client' | 'internal')}
                options={[
                  { value: 'client', label: t('project.kind.client') },
                  { value: 'internal', label: t('project.kind.internal') },
                ]}
                ariaLabel={t('project.editor.kind')}
              />
            </Field>
            <Field label={t('project.editor.description')}>
              <textarea className="field" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
            </Field>
          </>
        )}

        <Field label={t('project.editor.parent')}>
          <Select
            value={parentId}
            onChange={(val) => setParentId(val)}
            options={[
              { value: '', label: t('project.editor.parentNone') },
              ...parentOptions.map((p) => ({ value: p.id, label: `${p.code} ${p.name}` })),
            ]}
            ariaLabel={t('project.editor.parent')}
          />
        </Field>

        {own.group}

        {fieldError !== null && (
          <p className="field-error" role="alert">
            {fieldError}
          </p>
        )}
        {/* The shared banner, as every other write in the Studio: it honours `partial` and `completed`
            (a save that landed before the book moved on is never "not changed") and never shows a raw key. */}
        {error !== null && <ErrorBanner error={error} />}
      </form>
      {askClientChange && (
        <ConfirmDialog
          message={t('project.confirm.clientChange')}
          confirmLabel={t('project.confirm.clientChangeConfirm')}
          cancelLabel={t('project.confirm.cancel')}
          onConfirm={() => {
            setAskClientChange(false);
            void save(true);
          }}
          onCancel={() => setAskClientChange(false)}
        />
      )}
    </Modal>
  );
}
