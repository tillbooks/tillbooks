/**
 * AccountDrawer, the create/edit overlay for a single account (spec A01 §6, US-A01.2/.3).
 *
 * Create mode collects number, name, type, an optional default VAT code, and the cost-centre flag,
 * then calls `create_account`. Edit mode reuses the same form but FREEZES number and type (a typed,
 * posted account is structurally fixed, spec §3): only name, default VAT, and the cost-centre flag
 * can change, via `update_account` plus the A05 `account_set_tax_default` control for the VAT default.
 * A `duplicate_number` rejection surfaces inline on the number field, never as a stack trace.
 */
import { useState } from 'react';

import { useClient } from '../../lib/client-context';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { isErr } from '../../lib/client';
import { useT } from '../../i18n';
import { ErrorBanner } from '../../components/states';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { Select } from '../../components/Select';
import { useCan, CAP } from '../../lib/capabilities';
import type { Err } from '../../lib/client';
import {
  ACCOUNT_TYPES,
  FX_REVALUATION_MODES,
  GROUP_EXPECTED_TYPE,
  canRevalue,
  groupOf,
  type Account,
  type AccountType,
  type FxRevaluationMode,
  type VatCode,
} from './model';

export interface AccountDrawerProps {
  mode: 'create' | 'edit';
  workspaceId: string;
  vatCodes: VatCode[];
  /** The account being edited. Ignored in create mode. */
  account?: Account;
  onClose: () => void;
  /** Called after a successful write so the list can reload; `createdId` names a new account. */
  onSaved: (createdId?: string) => void;
}

export function AccountDrawer({
  mode,
  workspaceId,
  vatCodes,
  account,
  onClose,
  onSaved,
}: AccountDrawerProps) {
  const t = useT();
  const client = useClient();
  /**
   * The VAT default is the ONE control in this drawer that is not `manage_chart`: in EDIT mode it
   * rides the dedicated A05 verb `account_set_tax_default`, which the engine gates on
   * `manage_vat_config`. So the field renders in edit mode only when that capability is held, and
   * the save path skips the A05 call without it, or a chart-only role's whole save would be refused
   * over a field it never touched. In CREATE mode the default rides `create_account` itself
   * (`manage_chart`), so the field always renders there.
   */
  const canSetVatDefault = useCan(CAP.manageVatConfig);

  const kept = useKeptForm(workspaceId, 'accounts.new', { on: mode === 'create', onAct: () => setFormError(null) });
  const [number, setNumber] = useKept(kept, 'number', account?.number ?? '');
  const [name, setName] = useKept(kept, 'name', account?.name ?? '');
  const [type, setType] = useKept<AccountType>(kept, 'type', account?.type ?? 'expense');
  const [vatDefault, setVatDefault] = useKept(kept, 'vatDefault', account?.vatCodeDefault ?? '');
  const [costCenterAllowed, setCostCenterAllowed] = useKept(kept, 'costCenterAllowed', account?.costCenterAllowed ?? false);
  // D142 amendment: "Beleg = Kontoauszug". Set on an existing account through `update_account` (its own
  // edit right); a new account starts off and is flagged afterwards.
  const [statementIsVoucher, setStatementIsVoucher] = useState(account?.statementIsVoucher ?? false);

  // D330 (A22 §4a.2): the rules decide until a person does. On an existing account only, like the flag above.
  const [fxRevaluation, setFxRevaluation] = useState<FxRevaluationMode>(account?.fxRevaluation ?? 'auto');

  const [numberError, setNumberError] = useState<string | null>(null);
  const [formError, setFormError] = useState<Err | null>(null);
  const [saving, setSaving] = useState(false);

  const frozen = mode === 'edit';
  const typeMismatch =
    number.trim() !== '' && GROUP_EXPECTED_TYPE[groupOf(number)] !== type;

  async function handleSave() {
    setSaving(true);
    setNumberError(null);
    setFormError(null);
    let createdId: string | undefined;

    if (mode === 'create') {
      const resp = await client.call('create_account', {
        idempotencyKey: kept.key(),
        workspaceId,
        number: number.trim(),
        name: name.trim(),
        type,
        vatCodeDefault: vatDefault === '' ? undefined : vatDefault,
        costCenterAllowed,
      });
      if (isErr(resp.body)) {
        finishError(resp.body);
        return;
      }
      if (typeof resp.body.accountId === 'string') createdId = resp.body.accountId;
    } else {
      const accountId = account?.id;
      if (accountId === undefined) {
        setSaving(false);
        return;
      }
      const updateResp = await client.call('update_account', {
        workspaceId,
        accountId,
        name: name.trim(),
        costCenterAllowed,
        // Critic R2-3a: only a real change is sent, so a rename never pins the seed default as an
        // explicit value (the engine keeps NULL = "follow the seed" until someone decides).
        ...(statementIsVoucher !== (account?.statementIsVoucher ?? false) ? { statementIsVoucher } : {}),
        ...(fxRevaluation !== (account?.fxRevaluation ?? 'auto') ? { fxRevaluation } : {}),
      });
      if (isErr(updateResp.body)) {
        finishError(updateResp.body);
        return;
      }
      // The default VAT rides the dedicated A05 control (omit taxCode to clear it). Skipped without
      // `manage_vat_config`: the field is hidden then, so there is nothing to save, and making the
      // call anyway would fail the whole edit over a control the actor never saw.
      if (canSetVatDefault) {
        const taxResp = await client.call('account_set_tax_default', {
          workspaceId,
          accountId,
          taxCode: vatDefault === '' ? undefined : vatDefault,
        });
        if (isErr(taxResp.body)) {
          finishError(taxResp.body);
          return;
        }
      }
    }

    setSaving(false);
    onSaved(createdId);
    onClose();
  }

  function finishError(err: Err) {
    setSaving(false);
    if (err.error === 'duplicate_number') {
      setNumberError(t('account.err.duplicateNumber'));
    } else {
      setFormError(err);
    }
  }

  return (
    <DetailDrawer
      open
      onClose={onClose}
      title={mode === 'create' ? t('account.new') : t('account.editTitle')}
      closeLabel={t('account.close')}
      kept={kept}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('account.cancel')}
          </button>
          <button type="button" className="btn btn--primary" disabled={saving} onClick={handleSave}>
            {t('account.save')}
          </button>
        </>
      }
    >
      <div className="acc-form form-stack">
        {formError !== null && <ErrorBanner error={formError} />}

        <Field label={t('account.number')} error={numberError ?? undefined} size="code">
          <input
            className="field acc-input t-num"
            value={number}
            disabled={frozen}
            inputMode="numeric"
            onChange={(event) => setNumber(event.target.value)}
          />
        </Field>

        <Field label={t('account.name')}>
          <input
            className="field acc-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>

        <Field
          label={t('account.typeLabel')}
          size="short"
          hint={typeMismatch && !frozen ? t('account.warn.typeMismatch') : undefined}
        >
          <Select
            value={type}
            disabled={frozen}
            onChange={(value) => setType(value as AccountType)}
            options={ACCOUNT_TYPES.map((value) => ({ value, label: t(`account.type.${value}`) }))}
            ariaLabel={t('account.typeLabel')}
          />
        </Field>

        {(mode === 'create' || canSetVatDefault) && (
          <Field label={t('account.vatDefault')}>
            <Select
              value={vatDefault ?? ''}
              onChange={(value) => setVatDefault(value)}
              options={[
                { value: '', label: t('account.vatNone') },
                ...vatCodes.map((code) => ({ value: code.code, label: code.label })),
              ]}
              ariaLabel={t('account.vatDefault')}
            />
          </Field>
        )}

        {frozen && account !== undefined && canRevalue(account) && (
          <Field label={t('account.fxRevaluation.label')} size="short">
            <Select
              value={fxRevaluation}
              onChange={(value) => setFxRevaluation(value as FxRevaluationMode)}
              options={FX_REVALUATION_MODES.map((value) => ({ value, label: t(`account.fxRevaluation.${value}`) }))}
              ariaLabel={t('account.fxRevaluation.label')}
            />
          </Field>
        )}

        <label className="acc-checkbox">
          <input
            type="checkbox"
            checked={costCenterAllowed}
            onChange={(event) => setCostCenterAllowed(event.target.checked)}
          />
          <span>{t('account.costCenterAllowed')}</span>
        </label>

        {frozen && (
          <span className="acc-checkbox">
            <label className="acc-checkbox">
              <input
                type="checkbox"
                checked={statementIsVoucher}
                aria-describedby="acc-statement-voucher-hint"
                onChange={(event) => setStatementIsVoucher(event.target.checked)}
              />
              <span>{t('account.statementIsVoucher')}</span>
            </label>
            <span id="acc-statement-voucher-hint" className="visually-hidden">
              {t('account.statementIsVoucherHint')}
            </span>
            <IconButton icon="info" small context={t('account.statementIsVoucherHint')} />
          </span>
        )}
      </div>
    </DetailDrawer>
  );
}
