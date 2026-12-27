/**
 * D241 (area 11 Anlagen), THE ASSET MASTER FORM: the field groups of the `asset` form (G23, `forms_get`), drawn in
 * the workspace's order inside the register's drawer. A group the workspace, the standard or this person hides is
 * left out, and its values are sent as they are, never emptied (an-set-forms). The groups the owner picked off by
 * default (Fremdwährung, Versicherung, MWST, Leasing, Anhang) start hidden; the gear in the drawer head switches a
 * group on for one person, the Formulare screen for the workspace.
 *
 * The rows it carries: the depreciation start (an-stamm-in-service), the residual value in CHF (an-stamm-residual),
 * the degressive rate a declining asset must have, prefilled from its category (an-meth-declining-rate), the cost
 * centre (an-stamm-cost-center), location and responsible person picked, never typed (an-loc-responsible), the
 * supplier and the purchase invoice (an-stamm-supplier), the purchase in its own currency (an-stamm-fx), serial,
 * barcode, maker, model and warranty (an-stamm-tracking), the insurance value (an-stamm-insurance), the input tax,
 * the property kind and the private share (an-ch-vat-zeitwert, an-ch-private-use), the lease (an-ch-leasing) and
 * the Anhang facts (an-ch-anhang).
 *
 * Money is typed in major units and sent in Rappen; a percent is typed as a percent and sent in basis points. An
 * edit sends only what changed, so a locked financial field that was not touched never trips the engine's
 * `financial_fields_locked` (the engine stays the real gate).
 */
import { useEffect, useState, type ReactNode } from 'react';

import type { KeptForm } from '../../lib/useKeptForm';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useI18n, useT } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { DateField } from '../../components/DateField';
import { Select } from '../../components/Select';
import { Field } from '../../components/Field';
import { PageViewMenu } from '../../components/PageViewMenu';
import { takesRate, takesUnits, useMethodChoices, withStored } from './storedValue';

/** The standard groups of the `asset` form (`src/core/customization/forms/defs.ts`), until it loads. */
export const ASSET_FORM_GROUPS = ['basics', 'purchase', 'fx', 'tracking', 'insurance', 'vat', 'leasing', 'anhang'] as const;
/** The groups the standard keeps off (the owner's "aus als Standard"). */
export const ASSET_FORM_STANDARD_OFF = ['fx', 'insurance', 'vat', 'leasing', 'anhang'];

/** The `asset` form as `forms_get` answers it (the parts this form reads). */
export interface AssetFormDef {
  groups: {
    key: string;
    label: { en: string; 'de-CH': string };
    hiddenBy: 'workspace' | 'standard' | 'person' | null;
    personMayHide: boolean;
  }[];
}

/** The master fields this form edits. Every money and percent value is the string the person typed. */
export interface AssetFormDraft {
  categoryId: string;
  name: string;
  acquisitionDate: string;
  costMajor: string;
  depreciationStartDate: string;
  depreciationMethod: string;
  usefulLifeMonths: string;
  decliningRatePct: string;
  totalUnits: string;
  residualMajor: string;
  costCenterId: string;
  locationId: string;
  responsibleUserId: string;
  notes: string;
  supplierContactId: string;
  purchaseDocumentId: string;
  purchaseCurrency: string;
  purchaseAmountMajor: string;
  purchaseFxRate: string;
  serialNumber: string;
  barcode: string;
  manufacturer: string;
  model: string;
  warrantyUntil: string;
  insuranceMajor: string;
  inputTaxMajor: string;
  vatPropertyKind: string;
  privateSharePct: string;
  ownership: string;
  leaseRemainingMajor: string;
  leaseEndDate: string;
  pledged: boolean;
  retentionOfTitle: boolean;
  unitName: string;
}

export const EMPTY_FORM: AssetFormDraft = {
  categoryId: '',
  name: '',
  acquisitionDate: '',
  costMajor: '',
  depreciationStartDate: '',
  depreciationMethod: 'straight_line',
  usefulLifeMonths: '',
  decliningRatePct: '',
  totalUnits: '',
  residualMajor: '',
  costCenterId: '',
  locationId: '',
  responsibleUserId: '',
  notes: '',
  supplierContactId: '',
  purchaseDocumentId: '',
  purchaseCurrency: '',
  purchaseAmountMajor: '',
  purchaseFxRate: '',
  serialNumber: '',
  barcode: '',
  manufacturer: '',
  model: '',
  warrantyUntil: '',
  insuranceMajor: '',
  inputTaxMajor: '',
  vatPropertyKind: '',
  privateSharePct: '',
  ownership: 'owned',
  leaseRemainingMajor: '',
  leaseEndDate: '',
  pledged: false,
  retentionOfTitle: false,
  unitName: '',
};

/** The fields of the groups a workspace or a person can hide: a new asset shows such a group while it holds something. */
const GROUP_FIELDS: Record<string, readonly (keyof AssetFormDraft)[]> = {
  purchase: ['supplierContactId', 'purchaseDocumentId'],
  fx: ['purchaseCurrency', 'purchaseAmountMajor', 'purchaseFxRate'],
  tracking: ['serialNumber', 'barcode', 'manufacturer', 'model', 'warrantyUntil'],
  insurance: ['insuranceMajor'],
  vat: ['inputTaxMajor', 'vatPropertyKind'],
  leasing: ['ownership'],
  anhang: ['pledged', 'retentionOfTitle'],
};

/** The asset fields the form reads, as the asset reads answer them (each null when the engine has none). */
export interface AssetMasterFields {
  categoryId: string;
  name: string;
  acquisitionDate: string;
  acquisitionCostRappen: number;
  residualValueRappen: number;
  usefulLifeMonths: number | null;
  depreciationMethod: string;
  decliningRateBp: number | null;
  totalEstimatedUnits: number | null;
  depreciationStartDate: string | null;
  costCenterId: string | null;
  locationId: string | null;
  responsibleUserId: string | null;
  notes: string | null;
  supplierContactId: string | null;
  purchaseDocumentType: string | null;
  purchaseDocumentId: string | null;
  purchaseCurrency: string | null;
  purchaseAmountMinor: number | null;
  purchaseFxRate: string | null;
  serialNumber: string | null;
  barcode: string | null;
  manufacturer: string | null;
  model: string | null;
  warrantyUntil: string | null;
  insuranceValueRappen: number | null;
  inputTaxRappen: number | null;
  vatPropertyKind: string | null;
  privateShareBp: number | null;
  ownership: string | null;
  leaseRemainingRappen: number | null;
  leaseEndDate: string | null;
  pledged: boolean | null;
  retentionOfTitle: boolean | null;
  /** What a units-of-production asset is counted in (m², km); null when nobody named it. */
  unitName: string | null;
}

const major = (minor: number | null): string => (minor === null ? '' : (minor / 100).toFixed(2));
const pct = (bp: number | null): string => (bp === null ? '' : String(bp / 100));
const toMinor = (s: string): number | null => (s.trim() === '' ? null : Math.round(Number(s.trim()) * 100));
const toBp = (s: string): number | null => (s.trim() === '' ? null : Math.round(Number(s.trim()) * 100));
const text = (s: string): string | null => (s.trim() === '' ? null : s.trim());

export function formFromAsset(a: AssetMasterFields): AssetFormDraft {
  return {
    categoryId: a.categoryId,
    name: a.name,
    acquisitionDate: a.acquisitionDate,
    costMajor: major(a.acquisitionCostRappen),
    depreciationStartDate: a.depreciationStartDate ?? '',
    depreciationMethod: a.depreciationMethod,
    usefulLifeMonths: a.usefulLifeMonths === null ? '' : String(a.usefulLifeMonths),
    decliningRatePct: pct(a.decliningRateBp),
    totalUnits: typeof a.totalEstimatedUnits === 'number' ? String(a.totalEstimatedUnits) : '',
    residualMajor: a.residualValueRappen === 0 ? '' : major(a.residualValueRappen),
    costCenterId: a.costCenterId ?? '',
    locationId: a.locationId ?? '',
    responsibleUserId: a.responsibleUserId ?? '',
    notes: a.notes ?? '',
    supplierContactId: a.supplierContactId ?? '',
    purchaseDocumentId: a.purchaseDocumentId ?? '',
    purchaseCurrency: a.purchaseCurrency ?? '',
    purchaseAmountMajor: major(a.purchaseAmountMinor),
    purchaseFxRate: a.purchaseFxRate ?? '',
    serialNumber: a.serialNumber ?? '',
    barcode: a.barcode ?? '',
    manufacturer: a.manufacturer ?? '',
    model: a.model ?? '',
    warrantyUntil: a.warrantyUntil ?? '',
    insuranceMajor: major(a.insuranceValueRappen),
    inputTaxMajor: major(a.inputTaxRappen),
    vatPropertyKind: a.vatPropertyKind ?? '',
    privateSharePct: pct(a.privateShareBp),
    ownership: a.ownership ?? 'owned',
    leaseRemainingMajor: major(a.leaseRemainingRappen),
    leaseEndDate: a.leaseEndDate ?? '',
    pledged: a.pledged === true,
    retentionOfTitle: a.retentionOfTitle === true,
    unitName: a.unitName ?? '',
  };
}

/** True when the draft can be saved: a declining asset names its rate (an-meth-declining-rate). */
export function decliningRateMissing(d: AssetFormDraft): boolean {
  return d.depreciationMethod === 'declining_balance' && (d.decliningRatePct.trim() === '' || !(Number(d.decliningRatePct) > 0));
}

/** True when an asset depreciated by output names no whole total: no run could ever charge it. */
export function totalUnitsMissing(d: AssetFormDraft): boolean {
  return takesUnits(d.depreciationMethod) && !(Number.isSafeInteger(Number(d.totalUnits)) && Number(d.totalUnits) > 0);
}

/** The financial baseline the engine freezes once the asset left draft. */
const FINANCIAL_KEYS = new Set([
  'acquisitionDate',
  'acquisitionCostRappen',
  'depreciationMethod',
  'usefulLifeMonths',
  'decliningRateBp',
  'totalEstimatedUnits',
  'residualValueRappen',
  'depreciationStartDate',
]);

/** Every engine field of the draft, null where empty. One mapping for create and edit. */
export function engineFields(d: AssetFormDraft): Record<string, unknown> {
  const life = d.usefulLifeMonths.trim();
  return {
    name: d.name.trim(),
    acquisitionDate: d.acquisitionDate,
    acquisitionCostRappen: toMinor(d.costMajor) ?? 0,
    depreciationStartDate: text(d.depreciationStartDate),
    depreciationMethod: d.depreciationMethod,
    usefulLifeMonths: d.depreciationMethod === 'none' || life === '' ? null : Number(life),
    decliningRateBp: takesRate(d.depreciationMethod) ? toBp(d.decliningRatePct) : null,
    totalEstimatedUnits: takesUnits(d.depreciationMethod) && d.totalUnits.trim() !== '' ? Number(d.totalUnits) : null,
    residualValueRappen: toMinor(d.residualMajor) ?? 0,
    costCenterId: text(d.costCenterId),
    notes: text(d.notes),
    supplierContactId: text(d.supplierContactId),
    purchaseDocumentType: text(d.purchaseDocumentId) === null ? null : 'vendor_bill',
    purchaseDocumentId: text(d.purchaseDocumentId),
    purchaseCurrency: text(d.purchaseCurrency)?.toUpperCase() ?? null,
    purchaseAmountMinor: toMinor(d.purchaseAmountMajor),
    purchaseFxRate: text(d.purchaseFxRate),
    serialNumber: text(d.serialNumber),
    barcode: text(d.barcode),
    manufacturer: text(d.manufacturer),
    model: text(d.model),
    warrantyUntil: text(d.warrantyUntil),
    insuranceValueRappen: toMinor(d.insuranceMajor),
    inputTaxRappen: toMinor(d.inputTaxMajor),
    vatPropertyKind: text(d.vatPropertyKind),
    privateShareBp: toBp(d.privateSharePct),
    ownership: d.ownership === 'leased' ? 'leased' : 'owned',
    leaseRemainingRappen: d.ownership === 'leased' ? toMinor(d.leaseRemainingMajor) : null,
    leaseEndDate: d.ownership === 'leased' ? text(d.leaseEndDate) : null,
    pledged: d.pledged,
    retentionOfTitle: d.retentionOfTitle,
    unitName: text(d.unitName),
  };
}

/** The `asset_create` input: every field that carries a value (an empty one is the engine's default). */
export function createInputOf(d: AssetFormDraft): Record<string, unknown> {
  const out: Record<string, unknown> = { categoryId: d.categoryId };
  for (const [k, v] of Object.entries(engineFields(d))) {
    if (v === null || v === false) continue;
    // An empty residual is the category's; a typed 0 is the person's own.
    if (k === 'residualValueRappen' && d.residualMajor.trim() === '') continue;
    if (k === 'ownership' && v === 'owned') continue;
    // The unit's field stands only with this method: typed for it and left behind, it stays here.
    if (k === 'unitName' && d.depreciationMethod !== 'units_of_production') continue;
    out[k] = v;
  }
  if (text(d.locationId) !== null) out.locationId = d.locationId;
  if (text(d.responsibleUserId) !== null) out.responsibleUserId = d.responsibleUserId;
  return out;
}

/**
 * The `asset_update` patch: only the fields that changed against the asset as it was read. A cleared text goes as
 * '' (the engine's "clear"), a cleared number as null. While the asset is locked the financial baseline is never
 * sent, so an untouched locked field cannot be refused.
 */
export function patchOf(d: AssetFormDraft, before: AssetFormDraft, locked: boolean): Record<string, unknown> {
  const now = engineFields(d);
  const was = engineFields(before);
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(now)) {
    if (locked && FINANCIAL_KEYS.has(k)) continue;
    if (JSON.stringify(v) === JSON.stringify(was[k])) continue;
    patch[k] = v === null && typeof was[k] === 'string' ? '' : v;
  }
  return patch;
}

/**
 * The asset form as this workspace and this person see it, and the gear that hides a group for this person.
 * Until `forms_get` answers, the standard groups with the standard's off groups hidden.
 */
export function useAssetFormLayout(workspaceId: string | null): {
  order: readonly string[];
  isHidden: (key: string) => boolean;
  gear: ReactNode;
} {
  const t = useT();
  const { locale } = useI18n();
  const client = useClient();
  const [form, setForm] = useState<AssetFormDef | null>(null);
  const [personHidden, setPersonHidden] = usePref<Record<string, string[]>>('forms.hidden_groups');
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('forms_get', { workspaceId, entityKind: 'asset' }).then(({ body }) => {
      if (live && !isErr(body)) setForm((body as unknown as { form: AssetFormDef }).form);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  const mine = personHidden?.asset ?? [];
  // On what is stored by then: the map holds the groups of every form.
  const hide = (key: string, hidden: boolean): void =>
    void setPersonHidden((all) => {
      const others = (all?.asset ?? []).filter((k) => k !== key);
      return { ...all, asset: hidden ? [...others, key] : others };
    });
  const order = form?.groups.map((g) => g.key) ?? ASSET_FORM_GROUPS;
  const isHidden = (key: string): boolean => {
    const g = form?.groups.find((x) => x.key === key);
    if (g === undefined) return form === null && ASSET_FORM_STANDARD_OFF.includes(key);
    return g.hiddenBy === 'workspace' || g.hiddenBy === 'standard' || (g.personMayHide && mine.includes(key));
  };
  const hideable = (form?.groups ?? []).filter((g) => g.personMayHide && g.hiddenBy !== 'workspace' && g.hiddenBy !== 'standard');
  const labelOf = (l: { en: string; 'de-CH': string }) => (locale === 'en' ? l.en : l['de-CH']);
  const gear =
    form === null || hideable.length === 0 ? null : (
      <PageViewMenu
        keys={['forms.hidden_groups']}
        allHref="/forms"
        icon="customize"
        name={t('assets.form.gear')}
        lead={
          <div role="group" aria-label={t('assets.form.gear')} className="fa-form-hide">
            {hideable.map((g) => (
              <label key={g.key} className="fa-check">
                <input
                  type="checkbox"
                  checked={!mine.includes(g.key)}
                  onChange={(event) => hide(g.key, !event.target.checked)}
                />
                <span>{labelOf(g.label)}</span>
              </label>
            ))}
          </div>
        }
      />
    );
  return { order, isHidden, gear };
}

export interface PickOption {
  value: string;
  label: string;
}

export interface AssetFormGroupsProps {
  draft: AssetFormDraft;
  /** The asset as it was read: its values stay choosable whatever the lists offer. */
  before: AssetFormDraft;
  workspaceId: string | null;
  onChange: (next: AssetFormDraft) => void;
  mode: 'create' | 'edit';
  /** The kept entry of a new asset: a field it holds something in stands, also while it is emptied. */
  kept?: KeptForm;
  /** The financial baseline is frozen (the asset left draft). */
  locked: boolean;
  order: readonly string[];
  isHidden: (key: string) => boolean;
  categories: PickOption[];
  onCategoryChange: (categoryId: string) => void;
  costCenters: PickOption[];
  locations: PickOption[];
  people: PickOption[];
  suppliers: PickOption[];
  bills: PickOption[];
  /** The name of a stored record the lists no longer offer (archived, a supplier who is none any more). */
  nameOf?: (id: string) => { label: string; archived: boolean } | undefined;
  /** D241 an-ch-private-use: the private share is drawn only while `assets.private_use` is on. */
  privateUse?: boolean;
  /** The share a newly ticked private use suggests, as a percent a month (`assets.private_share_bp` / 100). */
  privateShareDefaultPct?: string;
}

/** D241 an-ch-private-use: `assets.private_share_bp` as the percent the form suggests; 0.9 while unread. */
export function privateShareDefaultPct(body: unknown): string {
  const v = (body as { setting?: { value?: unknown } })?.setting?.value;
  return typeof v === 'number' && v > 0 ? String(v / 100) : '0.9';
}

/** The groups of the form, each a titled section, in the layout's order. */
export function AssetFormGroups(props: AssetFormGroupsProps) {
  const t = useT();
  const { draft: d, onChange, mode, locked } = props;
  // The share emptied to be typed again keeps its field; only the tick takes it away.
  const [privateEmptied, setPrivateEmptied] = useState(false);
  const set = (patch: Partial<AssetFormDraft>) => {
    if (patch.privateSharePct !== undefined) setPrivateEmptied(true);
    onChange({ ...d, ...patch });
  };
  const input = (key: keyof AssetFormDraft, id: string, type: 'text' | 'date' | 'money' | 'number' = 'text', disabled = false) =>
    type === 'date' ? (
      <DateField draft id={id} value={(d[key] as string) || null} disabled={disabled} onChange={(iso) => set({ [key]: iso ?? '' } as Partial<AssetFormDraft>)} />
    ) : (
    <input
      className="field"
      id={id}
      type={type === 'text' ? 'text' : 'number'}
      {...(type === 'money' ? { min: 0, step: '0.01' } : {})}
      {...(type === 'number' ? { min: 0, step: 'any' } : {})}
      value={d[key] as string}
      disabled={disabled}
      onChange={(e) => set({ [key]: e.target.value } as Partial<AssetFormDraft>)}
    />
  );
  const pick = (key: keyof AssetFormDraft, id: string, label: string, options: PickOption[], none: string) => {
    const known = props.nameOf?.(d[key] as string);
    return (
      <Field label={label} id={id} {...(known?.archived === true ? { info: t('assets.status.archived') } : {})}>
        <Select
          id={id}
          value={d[key] as string}
          onChange={(value) => set({ [key]: value } as Partial<AssetFormDraft>)}
          options={withStored(
            [{ value: '', label: none }, ...options],
            [props.before[key] as string, d[key] as string],
            (v) => props.nameOf?.(v)?.label ?? t('assets.form.stored.unlisted'),
          )}
          ariaLabel={label}
        />
      </Field>
    );
  };
  const methods = useMethodChoices(props.workspaceId);
  const methodOff = methods.reason(d.depreciationMethod);
  const rateMissing = decliningRateMissing(d);
  const unitsMissing = totalUnitsMissing(d);
  // an-ch-private-use: ticking the private use suggests the workspace's share, editable; unticking clears it.
  const privateOn = d.privateSharePct.trim() !== '';
  const holds = (field: string, now: boolean): boolean => mode === 'create' && (props.kept?.stands(field, now) ?? now);
  const privateField =
    props.privateUse === true || holds('private', privateOn) ? (
      <>
        <label className="fa-check">
          <input
            type="checkbox"
            checked={privateOn}
            onChange={(e) => {
              set({ privateSharePct: e.target.checked ? props.privateShareDefaultPct ?? '0.9' : '' });
              setPrivateEmptied(false);
            }}
          />
          <span>{t('assets.form.field.privateUse')}</span>
        </label>
        {(privateOn || privateEmptied) && (
          <Field label={t('assets.form.field.privateShare')} id="fa-private" size="code" info={t('assets.form.field.privateShareInfo')}>
            {input('privateSharePct', 'fa-private', 'number')}
          </Field>
        )}
      </>
    ) : null;
  const stands = (key: string): boolean =>
    (props.order.includes(key) && !props.isHidden(key)) || holds(key, (GROUP_FIELDS[key] ?? []).some((f) => d[f] !== EMPTY_FORM[f]));
  // The private share belongs to the MWST group; while that group is hidden it follows the basics instead, so
  // switching the private use on never needs a second switch to see its field.
  const privateInBasics = privateField !== null && !stands('vat');

  const GROUPS: Record<string, ReactNode> = {
    basics: (
      <>
        {mode === 'create' && (
          <Field label={t('assets.register.field.category')} id="fa-cat">
            <Select
              id="fa-cat"
              value={d.categoryId}
              onChange={(value) => props.onCategoryChange(value)}
              options={[{ value: '', label: t('assets.register.field.chooseCategory') }, ...props.categories]}
              ariaLabel={t('assets.register.field.category')}
            />
          </Field>
        )}
        <Field label={t('assets.register.field.name')} id="fa-name">
          {input('name', 'fa-name')}
        </Field>
        <Field label={t('assets.register.field.acquired')} id="fa-date" size="date">
          {input('acquisitionDate', 'fa-date', 'date', locked)}
        </Field>
        <Field label={t('assets.register.field.cost')} id="fa-cost" size="amount">
          {input('costMajor', 'fa-cost', 'money', locked)}
        </Field>
        <Field label={t('assets.form.field.depreciationStart')} id="fa-depr-start" size="date">
          {input('depreciationStartDate', 'fa-depr-start', 'date', locked)}
        </Field>
        <Field label={t('assets.register.field.method')} id="fa-method" {...(methodOff === undefined ? {} : { info: methodOff })}>
          <Select
            id="fa-method"
            value={d.depreciationMethod}
            disabled={locked}
            onChange={(value) => set({ depreciationMethod: value })}
            options={methods.options([...(mode === 'edit' ? [props.before.depreciationMethod] : []), d.depreciationMethod])}
            ariaLabel={t('assets.register.field.method')}
          />
        </Field>
        {d.depreciationMethod !== 'none' && (
          <Field label={t('assets.register.field.life')} id="fa-life" size="code">
            <input
              className="field"
              id="fa-life"
              type="number"
              min={1}
              value={d.usefulLifeMonths}
              disabled={locked}
              onChange={(e) => set({ usefulLifeMonths: e.target.value })}
            />
          </Field>
        )}
        {takesRate(d.depreciationMethod) && (
          <Field
            label={t('assets.form.field.decliningRate')}
            id="fa-rate"
            size="code"
            error={rateMissing && !locked ? t('assets.form.error.rateMissing') : undefined}
          >
            {input('decliningRatePct', 'fa-rate', 'number', locked)}
          </Field>
        )}
        {takesUnits(d.depreciationMethod) && (
          <Field
            label={t('assets.form.field.totalUnits')}
            id="fa-total-units"
            size="amount"
            error={unitsMissing && !locked ? t('assets.form.error.totalUnitsMissing') : undefined}
          >
            {input('totalUnits', 'fa-total-units', 'number', locked)}
          </Field>
        )}
        {d.depreciationMethod === 'units_of_production' && (
          <Field label={t('assets.form.field.unitName')} id="fa-unit" size="code" info={t('assets.form.field.unitNameInfo')}>
            {input('unitName', 'fa-unit')}
          </Field>
        )}
        <Field label={t('assets.form.field.residual')} id="fa-residual" size="amount">
          {input('residualMajor', 'fa-residual', 'money', locked)}
        </Field>
        {pick('costCenterId', 'fa-cc', t('assets.form.field.costCenter'), props.costCenters, t('assets.form.field.costCenterFromCategory'))}
        {mode === 'create' && pick('locationId', 'fa-loc', t('assets.form.field.location'), props.locations, t('assets.form.none'))}
        {mode === 'create' && pick('responsibleUserId', 'fa-resp', t('assets.form.field.responsible'), props.people, t('assets.form.none'))}
        <Field label={t('assets.register.field.notes')} id="fa-notes" size="full">
          {input('notes', 'fa-notes')}
        </Field>
        {privateInBasics && privateField}
      </>
    ),
    purchase: (
      <>
        {pick('supplierContactId', 'fa-supplier', t('assets.form.field.supplier'), props.suppliers, t('assets.form.none'))}
        {pick('purchaseDocumentId', 'fa-bill', t('assets.form.field.purchaseDocument'), props.bills, t('assets.form.none'))}
      </>
    ),
    fx: (
      <>
        <Field label={t('assets.form.field.purchaseCurrency')} id="fa-fx-cur" size="code">
          <input className="field" id="fa-fx-cur" maxLength={3} value={d.purchaseCurrency} onChange={(e) => set({ purchaseCurrency: e.target.value.toUpperCase() })} />
        </Field>
        <Field label={t('assets.form.field.purchaseAmount')} id="fa-fx-amount" size="amount">
          {input('purchaseAmountMajor', 'fa-fx-amount', 'money')}
        </Field>
        <Field label={t('assets.form.field.purchaseFxRate')} id="fa-fx-rate" size="code">
          {input('purchaseFxRate', 'fa-fx-rate')}
        </Field>
      </>
    ),
    tracking: (
      <>
        <Field label={t('assets.register.field.serial')} id="fa-serial" size="short">
          {input('serialNumber', 'fa-serial')}
        </Field>
        <Field label={t('assets.form.field.barcode')} id="fa-barcode" size="short">
          {input('barcode', 'fa-barcode')}
        </Field>
        <Field label={t('assets.form.field.manufacturer')} id="fa-maker">
          {input('manufacturer', 'fa-maker')}
        </Field>
        <Field label={t('assets.form.field.model')} id="fa-model">
          {input('model', 'fa-model')}
        </Field>
        <Field label={t('assets.form.field.warrantyUntil')} id="fa-warranty" size="date">
          {input('warrantyUntil', 'fa-warranty', 'date')}
        </Field>
      </>
    ),
    insurance: (
      <Field label={t('assets.form.field.insuranceValue')} id="fa-insurance" size="amount">
        {input('insuranceMajor', 'fa-insurance', 'money')}
      </Field>
    ),
    vat: (
      <>
        <Field label={t('assets.form.field.inputTax')} id="fa-input-tax" size="amount">
          {input('inputTaxMajor', 'fa-input-tax', 'money')}
        </Field>
        {pick(
          'vatPropertyKind',
          'fa-property-kind',
          t('assets.form.field.propertyKind'),
          [
            { value: 'movable', label: t('assets.propertyKind.movable') },
            { value: 'immovable', label: t('assets.propertyKind.immovable') },
          ],
          t('assets.form.field.propertyKindFromCategory'),
        )}
        {!privateInBasics && privateField}
      </>
    ),
    leasing: (
      <>
        <Field label={t('assets.form.field.ownership')} id="fa-ownership">
          <Select
            id="fa-ownership"
            value={d.ownership}
            onChange={(value) => set({ ownership: value })}
            options={[
              { value: 'owned', label: t('assets.ownership.owned') },
              { value: 'leased', label: t('assets.ownership.leased') },
            ]}
            ariaLabel={t('assets.form.field.ownership')}
          />
        </Field>
        {d.ownership === 'leased' && (
          <>
            <Field label={t('assets.form.field.leaseRemaining')} id="fa-lease-rest" size="amount">
              {input('leaseRemainingMajor', 'fa-lease-rest', 'money')}
            </Field>
            <Field label={t('assets.form.field.leaseEnd')} id="fa-lease-end" size="date">
              {input('leaseEndDate', 'fa-lease-end', 'date')}
            </Field>
          </>
        )}
      </>
    ),
    anhang: (
      <>
        <label className="fa-check">
          <input type="checkbox" checked={d.pledged} onChange={(e) => set({ pledged: e.target.checked })} />
          <span>{t('assets.form.field.pledged')}</span>
        </label>
        <label className="fa-check">
          <input type="checkbox" checked={d.retentionOfTitle} onChange={(e) => set({ retentionOfTitle: e.target.checked })} />
          <span>{t('assets.form.field.retentionOfTitle')}</span>
        </label>
      </>
    ),
  };

  const shown = [...new Set([...props.order, ...ASSET_FORM_GROUPS])].filter((k) => GROUPS[k] !== undefined && stands(k));
  return (
    <>
      {shown.map((key) => (
        <section key={key} className="fa-form-group" data-form-group={key} aria-label={t(`assets.form.group.${key}`)}>
          {key !== 'basics' && <h3 className="fa-drawer-subtitle">{t(`assets.form.group.${key}`)}</h3>}
          <div className="form-stack">{GROUPS[key]}</div>
        </section>
      ))}
    </>
  );
}
