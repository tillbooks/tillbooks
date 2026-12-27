/**
 * G22's dialogs on the shared `Modal` (D118 B2): Start (the template radio and the period, the last
 * ended one pre-filled), Attest ("Eingereicht am", a date not before the export), Skip ("Nicht
 * zutreffend"), Abandon, Sign-off (a confirm with an optional reference), and leg 2's three:
 * Acknowledge (a warn validation, S9), GV (the attestation date; one before the sign-off warns) and
 * ConfirmAct. D204: no dialog needs a reason; an optional note shows only when `audit.ask_reason` is
 * `optional`. ConfirmAct (the consequence confirm in
 * front of every domain verb a posting row calls, D118 C4). Each carries its consequence sentence in
 * the body, keeps the typed value across a validation error, and renders its refusal inline.
 */
import { DateField } from '../../components/DateField';
import { Field } from '../../components/Field';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { Modal, type ModalRole } from '../../components/Modal';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Select } from '../../components/Select';
import { useT } from '../../i18n';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import { periodTitle, TEMPLATE_IDS, type PeriodOption, type TemplateId } from './model';

/**
 * The consequential confirms are alert dialogs: the role rides through a typed constant, never a
 * literal attribute, so the modal-role guard (`test/style/modal-role-on-allowed-element.test.mjs`)
 * reads it on Modal's own div (an allowed host) and not as a modal role planted on the `Modal` name.
 */
const ALERT_DIALOG: ModalRole = 'alertdialog';

export interface StartDialogProps {
  open: boolean;
  onClose: () => void;
  /** The period options per template; the VAT ones come from `vat_periods`, the others are derived locally. */
  periodsFor: (templateId: TemplateId) => PeriodOption[];
  defaultPeriodFor: (templateId: TemplateId) => string | null;
  /** The refusal code the last start returned, or null. */
  refusal: string | null;
  refusalPeriods: string[];
  /** The run that blocks the start: the `year_close` run (`year_close_in_progress`), or the one a return was handed in on (`period_filed`). */
  refusalRunId: string | null;
  working: boolean;
  onStart: (templateId: TemplateId, period: string) => void;
  /** The template the dialog opens on (`?start=`); the MWST-Periode when absent. */
  initialTemplateId?: TemplateId;
  /** The period it opens on, used only when the template offers it; else the template's default. */
  initialPeriod?: string | null;
}

export function StartDialog({ open, onClose, periodsFor, defaultPeriodFor, refusal, refusalPeriods, refusalRunId, working, onStart, initialTemplateId, initialPeriod = null }: StartDialogProps) {
  const t = useT();
  const id = useId();
  const firstTemplate: TemplateId = initialTemplateId ?? 'vat_period';
  const [templateId, setTemplateId] = useState<TemplateId>(firstTemplate);
  const [period, setPeriod] = useState<string>(() =>
    initialPeriod !== null && periodsFor(firstTemplate).some((p) => p.label === initialPeriod)
      ? initialPeriod
      : (defaultPeriodFor(firstTemplate) ?? periodsFor(firstTemplate)[0]?.label ?? ''),
  );
  const pick = (next: TemplateId) => {
    setTemplateId(next);
    setPeriod(defaultPeriodFor(next) ?? periodsFor(next)[0]?.label ?? '');
  };
  const periods = periodsFor(templateId);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (period !== '') onStart(templateId, period);
  };
  return (
    <DetailDrawer
      open={open}
      onClose={onClose}
      title={t('checklists.start.title')}
      closeLabel={t('checklists.dialog.close')}
      describedById={`${id}-consequence`}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('checklists.dialog.cancel')}
          </button>
          <button type="submit" form={`${id}-form`} className="btn btn--primary" disabled={working || period === ''}>
            {working ? t('checklists.start.working') : t('checklists.start.action')}
          </button>
        </>
      }
    >
      <form id={`${id}-form`} onSubmit={submit} className="chk-dialog-form">
        <fieldset className="chk-choice">
          <legend>{t('checklists.start.template')}</legend>
          {TEMPLATE_IDS.map((tid) => (
            <label key={tid} className="chk-choice-option">
              <input type="radio" className="chk-choice-input" name={`${id}-template`} value={tid} checked={templateId === tid} onChange={() => pick(tid)} />
              <span className="chk-choice-label">{t(`checklists.template.${tid}`)}</span>
              <span className="chk-choice-consequence">{t(`checklists.templateHint.${tid}`)}</span>
            </label>
          ))}
        </fieldset>
        <Field label={t(`checklists.start.period.${templateId}`)}>
          {periods.length === 0 ? (
            <p className="chk-dialog-template">{t('checklists.start.noPeriod')}</p>
          ) : (
            <Select
              id={`${id}-period`}
              value={period}
              onChange={(val) => setPeriod(val)}
              options={periods.map((p) => ({
                value: p.label,
                label: `${periodTitle(p.label)} (${p.periodStart} ${t('checklists.rangeTo')} ${p.periodEnd})${
                  p.filed ? ` ${t('checklists.start.filedSuffix')}` : ''
                }`,
              }))}
              ariaLabel={t(`checklists.start.period.${templateId}`)}
            />
          )}
        </Field>
        <p id={`${id}-consequence`} className="chk-consequence">
          {t(`checklists.start.consequence.${templateId}`)}
        </p>
        {refusal === 'needs_vat_config' && (
          <p className="chk-dialog-error" role="alert">
            {t('checklists.start.needsConfig')} <Link className="link-inline" to="/vat">{t('checklists.start.needsConfigCta')}</Link>
          </p>
        )}
        {refusal === 'period_not_filable' && (
          <p className="chk-dialog-error" role="alert">
            {t('checklists.start.notFilable', { periods: refusalPeriods.map(periodTitle).join(', ') })}
          </p>
        )}
        {refusal === 'period_not_ended' && (
          <p className="chk-dialog-error" role="alert">
            {t('checklists.start.notEnded')}
          </p>
        )}
        {refusal === 'year_already_closed' && (
          <p className="chk-dialog-error" role="alert">
            {t('checklists.start.yearClosed')}
          </p>
        )}
        {refusal === 'year_close_in_progress' && (
          <p className="chk-dialog-error" role="alert">
            {t('checklists.start.yearInProgress')}{' '}
            {refusalRunId !== null && <Link className="link-inline" onClick={onClose} to={`/abschluss?run=${encodeURIComponent(refusalRunId)}`}>{t('checklists.start.yearInProgressCta')}</Link>}
          </p>
        )}
        {refusal === 'period_filed' && (
          <p className="chk-dialog-error" role="alert">
            {t('checklists.start.handedIn', { period: refusalPeriods.map(periodTitle).join(', ') })}{' '}
            {refusalRunId !== null && <Link className="link-inline" onClick={onClose} to={`/abschluss?run=${encodeURIComponent(refusalRunId)}`}>{t('checklists.start.handedInCta')}</Link>}
          </p>
        )}
        {refusal !== null && !['needs_vat_config', 'period_not_filable', 'period_not_ended', 'year_already_closed', 'year_close_in_progress', 'period_filed'].includes(refusal) && (
          <p className="chk-dialog-error" role="alert">
            {t('checklists.error.refused', { code: refusal })}
          </p>
        )}
      </form>
    </DetailDrawer>
  );
}

export interface AttestDialogProps {
  open: boolean;
  onClose: () => void;
  /** The ISO day the export was recorded, or null when unknown. */
  exportedAt: string | null;
  today: string;
  portalUrl: string;
  refusal: string | null;
  refusalDetail: string | null;
  working: boolean;
  onAttest: (date: string) => void;
}

export function AttestDialog({ open, onClose, exportedAt, today, portalUrl, refusal, refusalDetail, working, onAttest }: AttestDialogProps) {
  const t = useT();
  const id = useId();
  const [date, setDate] = useState(today);
  const [localError, setLocalError] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      setLocalError(t('checklists.attest.needsDate'));
      return;
    }
    if (exportedAt !== null && date < exportedAt) {
      setLocalError(t('checklists.attest.beforeExport', { exportedAt }));
      return;
    }
    setLocalError(null);
    onAttest(date);
  };
  const error = localError ?? (refusal === null ? null : refusal === 'attestation_before_export' && refusalDetail !== null ? t('checklists.attest.beforeExport', { exportedAt: refusalDetail }) : refusal === 'attestation_in_future' ? t('checklists.attest.inFuture') : refusal === 'already_attested' ? t('checklists.attest.alreadyAttested', { date: refusalDetail ?? '' }) : t('checklists.error.refused', { code: refusal }));
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('checklists.attest.title')}
      closeLabel={t('checklists.dialog.close')}
      describedById={`${id}-consequence`}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('checklists.dialog.cancel')}
          </button>
          <button type="submit" form={`${id}-form`} className="btn btn--primary" disabled={working}>
            {working ? t('checklists.attest.working') : t('checklists.attest.action')}
          </button>
        </>
      }
    >
      <form id={`${id}-form`} onSubmit={submit} className="chk-dialog-form">
        <p>
          <a className="link-inline" href={portalUrl} target="_blank" rel="noreferrer noopener">
            {t('checklists.attest.portal')}
          </a>
        </p>
        <Field label={t('checklists.attest.date')}>
          <DateField draft id={`${id}-date`} value={date || null} onChange={(iso) => setDate(iso ?? '')} />
        </Field>
        <p id={`${id}-consequence`} className="chk-consequence">
          {t('checklists.attest.consequence')}
        </p>
        {error !== null && (
          <p className="chk-dialog-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}

export interface GvDialogProps {
  /** The step's own words: who approved differs with the legal form. */
  title: string;
  open: boolean;
  onClose: () => void;
  today: string;
  /** The ISO day the statements were signed off, or null. */
  signedAt: string | null;
  refusal: string | null;
  working: boolean;
  onAttest: (date: string, reason: string | null) => void;
}

/** The GV attestation (S7): a date; a GV before the sign-off warns (D204: an optional note only when the workspace asks). */
export function GvDialog({ title, open, onClose, today, signedAt, refusal, working, onAttest }: GvDialogProps) {
  const t = useT();
  const askReason = useAskReason();
  const id = useId();
  const [date, setDate] = useState(today);
  const [reason, setReason] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const predates = signedAt !== null && date < signedAt;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      setLocalError(t('checklists.gv.needsDate'));
      return;
    }
    setLocalError(null);
    onAttest(date, reason.trim().length === 0 ? null : reason.trim());
  };
  const error = localError ?? (refusal === null ? null : refusal === 'already_attested' ? t('checklists.gv.alreadyAttested') : t('checklists.error.refused', { code: refusal }));
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      closeLabel={t('checklists.dialog.close')}
      describedById={`${id}-consequence`}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('checklists.dialog.cancel')}
          </button>
          <button type="submit" form={`${id}-form`} className="btn btn--primary" disabled={working}>
            {working ? t('checklists.gv.working') : t('checklists.gv.action')}
          </button>
        </>
      }
    >
      <form id={`${id}-form`} onSubmit={submit} className="chk-dialog-form">
        <Field label={t('checklists.gv.date')}>
          <DateField draft id={`${id}-date`} value={date || null} onChange={(iso) => setDate(iso ?? '')} />
        </Field>
        {predates && askReason && (
          <Field label={t('checklists.gv.reason')}>
            <textarea className="field" id={`${id}-reason`} value={reason} onChange={(e) => setReason(e.target.value)} rows={2} />
          </Field>
        )}
        <p id={`${id}-consequence`} className="chk-consequence">
          {t('checklists.gv.consequence')}
        </p>
        {error !== null && (
          <p className="chk-dialog-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}

export interface ReasonDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  label: string;
  consequence: string;
  action: string;
  workingLabel: string;
  refusal: string | null;
  working: boolean;
  /** Danger styling for the abandon case. */
  danger?: boolean;
  /** A pre-filled reason (the Treuhänder handover, the Berichtigung). */
  initialReason?: string;
  /** The warning restated above the reason (the acknowledge dialog, S9). */
  lead?: ReactNode;
  /** D204: the note when the workspace asks for one and the person wrote it, else undefined. */
  onConfirm: (reason: string | undefined) => void;
}

/**
 * The Skip, Abandon and Acknowledge dialogs share one shape: a confirm with a consequence sentence.
 * D204: no reason is required; the note field shows only when `audit.ask_reason` is `optional`.
 */
export function ReasonDialog({ open, onClose, title, label, consequence, action, workingLabel, refusal, working, danger = false, initialReason = '', lead, onConfirm }: ReasonDialogProps) {
  const t = useT();
  const id = useId();
  const askReason = useAskReason();
  const [reason, setReason] = useState(initialReason);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onConfirm(askReason ? optionalReason(reason) : undefined);
  };
  const error = refusal === null ? null : t('checklists.error.refused', { code: refusal });
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      closeLabel={t('checklists.dialog.close')}
      role={ALERT_DIALOG}
      describedById={`${id}-consequence`}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('checklists.dialog.cancel')}
          </button>
          <button type="submit" form={`${id}-form`} className={danger ? 'btn btn--danger' : 'btn btn--primary'} disabled={working}>
            {working ? workingLabel : action}
          </button>
        </>
      }
    >
      <form id={`${id}-form`} onSubmit={submit} className="chk-dialog-form">
        {lead !== undefined && <div className="chk-dialog-lead">{lead}</div>}
        {askReason && (
          <Field label={label}>
            <textarea className="field" id={`${id}-reason`} value={reason} onChange={(e) => setReason(e.target.value)} rows={3} />
          </Field>
        )}
        <p id={`${id}-consequence`} className="chk-consequence">
          {consequence}
        </p>
        {error !== null && (
          <p className="chk-dialog-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}

export interface SignoffDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  consequence: string;
  /** When true the sign-off needs a reference (the payment item, the typed bank balance). */
  needsReference: boolean;
  referenceLabel?: string;
  referenceHint?: string;
  /** The refusal in words, where the row has some; else the code. */
  refusalWords?: string;
  refusal: string | null;
  working: boolean;
  onConfirm: (reference: string | null) => void;
}

/** The bridge review, the payment sign-off, the typed bank balance and the statements release: a confirm with an optional reference field. */
export function SignoffDialog({ open, onClose, title, consequence, needsReference, referenceLabel, referenceHint, refusalWords, refusal, working, onConfirm }: SignoffDialogProps) {
  const t = useT();
  const id = useId();
  const [reference, setReference] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (needsReference && reference.trim().length === 0) {
      setLocalError(t('checklists.signoff.needsReference'));
      return;
    }
    setLocalError(null);
    onConfirm(needsReference ? reference.trim() : null);
  };
  const error = localError ?? (refusal === null ? null : (refusalWords ?? t('checklists.error.refused', { code: refusal })));
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      closeLabel={t('checklists.dialog.close')}
      describedById={`${id}-consequence`}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('checklists.dialog.cancel')}
          </button>
          <button type="submit" form={`${id}-form`} className="btn btn--primary" disabled={working}>
            {working ? t('checklists.signoff.working') : t('checklists.signoff.action')}
          </button>
        </>
      }
    >
      <form id={`${id}-form`} onSubmit={submit} className="chk-dialog-form">
        {needsReference && (
          <Field label={referenceLabel ?? t('checklists.signoff.reference')}>
            <input className="field" id={`${id}-ref`} type="text" value={reference} onChange={(e) => setReference(e.target.value)} placeholder={referenceHint ?? t('checklists.signoff.referenceHint')} />
          </Field>
        )}
        <p id={`${id}-consequence`} className="chk-consequence">
          {consequence}
        </p>
        {error !== null && (
          <p className="chk-dialog-error" role="alert">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}

export interface ConfirmActDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  /** What will happen, in the surface's words (the count and total of a batch, the period). */
  body: ReactNode;
  /** The consequence sentence: the dial family's through ConsequenceLine, or the seal's own sentence. */
  consequence: ReactNode;
  action: string;
  refusal: string | null;
  working: boolean;
  onConfirm: () => void;
}

/** The confirm in front of every domain verb a posting row calls (S13, D118 C4): an alert dialog, never dismissed by a stray click. */
export function ConfirmActDialog({ open, onClose, title, body, consequence, action, refusal, working, onConfirm }: ConfirmActDialogProps) {
  const t = useT();
  const id = useId();
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      closeLabel={t('checklists.dialog.close')}
      role={ALERT_DIALOG}
      describedById={`${id}-consequence`}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('checklists.dialog.cancel')}
          </button>
          <button type="button" className="btn btn--primary" disabled={working} onClick={onConfirm}>
            {working ? t('checklists.act.working') : action}
          </button>
        </>
      }
    >
      <div className="chk-dialog-form">
        <div className="chk-dialog-lead">{body}</div>
        <div id={`${id}-consequence`}>{consequence}</div>
        {refusal !== null && (
          <p className="chk-dialog-error" role="alert">
            {t('checklists.error.refused', { code: refusal })}
          </p>
        )}
      </div>
    </Modal>
  );
}
