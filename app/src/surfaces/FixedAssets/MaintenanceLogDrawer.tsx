/**
 * H08, the MaintenanceLogDrawer: the right-hand create/edit panel for a fixed-asset maintenance log
 * entry. The asset is already known (the surface scopes it), so the drawer captures only the event:
 * date, type, title, description, performer (a free-text external party), a cost section (total or
 * parts + labour, entered in CHF major units and converted to Rappen by the surface on save), an
 * external reference and notes.
 *
 * On EDIT the identity fields (date, type, performer) are read-only: the engine holds them immutable
 * after create, so the drawer never offers to change them (it would only earn a rejection). The engine
 * is the real gate; this drawer's disabled states are the courteous half.
 */
import { DateField } from '../../components/DateField';
import type { Dispatch, SetStateAction } from 'react';

import type { Err } from '../../lib/client';
import { useT } from '../../i18n';
import { ErrorBanner } from '../../components/states';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { DetailDrawer } from '../../components/DetailDrawer';
import { parseAmountMinor } from '../../lib/decimalInput';

/** The registered maintenance types, mirrored from the engine's §H-ENUM (spec §4). */
const MAINTENANCE_TYPES = ['corrective', 'preventive', 'inspection', 'calibration', 'upgrade', 'other'] as const;

export interface MaintenanceDraft {
  logDate: string;
  maintenanceType: string;
  title: string;
  description: string;
  externalParty: string;
  costChf: string;
  partsChf: string;
  labourChf: string;
  externalReference: string;
  notes: string;
}

export const EMPTY_MAINTENANCE_DRAFT: MaintenanceDraft = {
  logDate: '',
  maintenanceType: 'corrective',
  title: '',
  description: '',
  externalParty: '',
  costChf: '',
  partsChf: '',
  labourChf: '',
  externalReference: '',
  notes: '',
};

export interface MaintenanceLogDrawerProps {
  mode: 'create' | 'edit';
  draft: MaintenanceDraft;
  setDraft: Dispatch<SetStateAction<MaintenanceDraft>>;
  writeError: Err | null;
  canWrite: boolean;
  onSubmit: () => void;
  onClose: () => void;
}

export function MaintenanceLogDrawer({ mode, draft, setDraft, writeError, canWrite, onSubmit, onClose }: MaintenanceLogDrawerProps) {
  const t = useT();
  const set = (patch: Partial<MaintenanceDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const isEdit = mode === 'edit';
  // A cost nobody can read is said at its field and never left out of the entry without a word.
  const unread = (text: string) => (text.trim() !== '' && parseAmountMinor(text) === null ? t('assets.maintenance.invalidCost') : undefined);
  const costs = [draft.costChf, draft.partsChf, draft.labourChf];

  return (
    <DetailDrawer
      open
      onClose={onClose}
      title={isEdit ? t('assets.maintenance.form.editTitle') : t('assets.maintenance.form.createTitle')}
      closeLabel={t('assets.common.close')}
      footer={
        <>
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            {t('assets.maintenance.back')}
          </button>
          <button
            type="button"
            className="btn btn--secondary"
            onClick={onSubmit}
            disabled={!canWrite || draft.title.trim() === '' || (!isEdit && draft.logDate.trim() === '') || costs.some((c) => unread(c) !== undefined)}
          >
            {t('assets.maintenance.save')}
          </button>
        </>
      }
    >
      {writeError && <ErrorBanner error={writeError} />}

      <Field label={t('assets.maintenance.field.logDate')} id="fa-mnt-date">
        <DateField id="fa-mnt-date" value={draft.logDate || null} onChange={(v) => set({ logDate: (v ?? '') })} disabled={isEdit} />
      </Field>

      <Field label={t('assets.maintenance.field.type')} id="fa-mnt-type">
        <Select
          id="fa-mnt-type"
          value={draft.maintenanceType}
          disabled={isEdit}
          onChange={(value) => set({ maintenanceType: value })}
          options={MAINTENANCE_TYPES.map((ty) => ({ value: ty, label: t(`assets.maintenance.type.${ty}`) }))}
          ariaLabel={t('assets.maintenance.field.type')}
        />
      </Field>

      <Field label={t('assets.maintenance.field.title')} id="fa-mnt-title">
        <input className="field" id="fa-mnt-title" value={draft.title} maxLength={200} onChange={(e) => set({ title: e.target.value })} />
      </Field>

      <Field label={t('assets.maintenance.field.description')} id="fa-mnt-desc">
        <textarea className="field" id="fa-mnt-desc" value={draft.description} rows={3} onChange={(e) => set({ description: e.target.value })} />
      </Field>

      <Field label={t('assets.maintenance.field.externalParty')} id="fa-mnt-party">
        <input className="field"
          id="fa-mnt-party"
          value={draft.externalParty}
          disabled={isEdit}
          onChange={(e) => set({ externalParty: e.target.value })}
        />
      </Field>

      <fieldset className="fa-fieldset">
        <legend>{t('assets.maintenance.field.cost')}</legend>
        <Field label={t('assets.maintenance.field.costTotal')} id="fa-mnt-cost" error={unread(draft.costChf)}>
          <input className="field" id="fa-mnt-cost" inputMode="decimal" value={draft.costChf} onChange={(e) => set({ costChf: e.target.value })} />
        </Field>
        <Field label={t('assets.maintenance.field.partsCost')} id="fa-mnt-parts" error={unread(draft.partsChf)}>
          <input className="field" id="fa-mnt-parts" inputMode="decimal" value={draft.partsChf} onChange={(e) => set({ partsChf: e.target.value })} />
        </Field>
        <Field label={t('assets.maintenance.field.labourCost')} id="fa-mnt-labour" error={unread(draft.labourChf)}>
          <input className="field" id="fa-mnt-labour" inputMode="decimal" value={draft.labourChf} onChange={(e) => set({ labourChf: e.target.value })} />
        </Field>
      </fieldset>

      <Field label={t('assets.maintenance.field.externalReference')} id="fa-mnt-ref">
        <input className="field" id="fa-mnt-ref" value={draft.externalReference} onChange={(e) => set({ externalReference: e.target.value })} />
      </Field>

      <Field label={t('assets.maintenance.field.notes')} id="fa-mnt-notes">
        <textarea className="field" id="fa-mnt-notes" value={draft.notes} rows={2} onChange={(e) => set({ notes: e.target.value })} />
      </Field>
    </DetailDrawer>
  );
}

export default MaintenanceLogDrawer;
