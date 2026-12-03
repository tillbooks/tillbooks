/**
 * D00 S5a: the bulk set over the Items selection (`items_bulk_update`). Three fields only, each "unverändert" until
 * the person picks a value: the sales VAT code (only active output, zero-rated and exempt codes are offered), the
 * revenue account (only unarchived income accounts) and the category. "Prüfen" runs the dry run and shows how many
 * items change and how many open lines keep their code; "Anwenden" commits with that digest. A refusal lands on its
 * field. Prices, unit and kind are never bulk-set (the engine refuses them).
 */

import { useState } from 'react';

import { Modal } from '../../components/Modal';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { useT } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { refusalText } from '../../components/states';
import type { Account, Category, VatCode } from './model';
import { isIncomeAccount } from './model';

/** The VAT kinds a sales code may have (the engine's `NATURAL_IN_KINDS`). */
const SALE_KINDS = new Set(['output', 'zero', 'exempt']);
const UNCHANGED = '';
const CLEAR = '__clear__';

/** A refusal code the engine answers, mapped to the field it belongs to. */
const FIELD_OF_ERROR: Record<string, 'defaultTaxCode' | 'revenueAccountId' | 'categoryId'> = {
  tax_code_wrong_direction: 'defaultTaxCode',
  tax_code_inactive: 'defaultTaxCode',
  unknown_tax_code: 'defaultTaxCode',
  account_archived: 'revenueAccountId',
  invalid_revenue_account: 'revenueAccountId',
  category_not_found: 'categoryId',
};

export interface BulkDryRun {
  digest: string;
  changes: { itemId: string }[];
  affected: { draftLines: number; openQuoteOrderLines: number; templateLines: number; unissuedInvoiceLines: number };
}

export interface BulkSetDialogProps {
  workspaceId: string;
  itemIds: string[];
  vatCodes: VatCode[];
  accounts: (Account & { archived?: boolean })[];
  categories: Category[];
  onClose: () => void;
  /** Called with the act id once the act is recorded, so the list offers its way back. */
  onDone: (actId: string) => void;
}

export function BulkSetDialog({ workspaceId, itemIds, vatCodes, accounts, categories, onClose, onDone }: BulkSetDialogProps) {
  const t = useT();
  const client = useClient();
  const [code, setCode] = useState(UNCHANGED);
  const [account, setAccount] = useState(UNCHANGED);
  const [category, setCategory] = useState(UNCHANGED);
  const [dry, setDry] = useState<BulkDryRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [fieldError, setFieldError] = useState<{ field: string; code: string } | null>(null);
  const [general, setGeneral] = useState<string | null>(null);

  const set: Record<string, string | null> = {};
  if (code !== UNCHANGED) set.defaultTaxCode = code === CLEAR ? null : code;
  if (account !== UNCHANGED) set.revenueAccountId = account === CLEAR ? null : account;
  if (category !== UNCHANGED) set.categoryId = category === CLEAR ? null : category;
  const nothing = Object.keys(set).length === 0;

  const unchangedOption = { value: UNCHANGED, label: t('item.bulkSet.unchanged') };
  const clearOption = { value: CLEAR, label: t('item.bulkSet.clear') };
  const codeOptions = [unchangedOption, clearOption, ...vatCodes.filter((c) => c.kind === undefined || SALE_KINDS.has(c.kind)).map((c) => ({ value: c.code, label: `${c.code} ${c.label}` }))];
  const accountOptions = [unchangedOption, clearOption, ...accounts.filter((a) => isIncomeAccount(a) && a.archived !== true).map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }))];
  const categoryOptions = [unchangedOption, clearOption, ...categories.map((c) => ({ value: c.id, label: c.name }))];

  function refused(body: { error: string; field?: unknown }) {
    const field = FIELD_OF_ERROR[body.error] ?? (typeof body.field === 'string' ? body.field : null);
    if (field !== null && ['defaultTaxCode', 'revenueAccountId', 'categoryId'].includes(field)) setFieldError({ field, code: body.error });
    else setGeneral(body.error);
  }

  async function check() {
    setBusy(true);
    setFieldError(null);
    setGeneral(null);
    const resp = await client.call('items_bulk_update', { workspaceId, itemIds, set, dryRun: true });
    setBusy(false);
    if (isErr(resp.body)) refused(resp.body);
    else setDry(resp.body as unknown as BulkDryRun);
  }

  async function apply() {
    if (dry === null) return;
    setBusy(true);
    const resp = await client.call('items_bulk_update', { workspaceId, itemIds, set, digest: dry.digest, idempotencyKey: `bulk-${dry.digest.slice(0, 16)}` });
    setBusy(false);
    if (isErr(resp.body)) {
      setDry(null);
      refused(resp.body);
      return;
    }
    onDone(String((resp.body as { actId?: unknown }).actId ?? ''));
  }

  const err = (field: string) => (fieldError?.field === field ? refusalText(t, fieldError.code) : undefined);
  const reset = () => setDry(null);

  return (
    <Modal
      open
      onClose={onClose}
      title={t('item.bulkSet.title', { n: itemIds.length })}
      closeLabel={t('item.bulk.clear')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('account.cancel')}
          </button>
          {dry === null ? (
            <button type="button" className="btn btn--primary" disabled={busy || nothing} onClick={() => void check()}>
              {t('item.bulkSet.check')}
            </button>
          ) : (
            <button type="button" className="btn btn--primary" disabled={busy || dry.changes.length === 0} onClick={() => void apply()}>
              {t('item.bulkSet.apply', { n: dry.changes.length })}
            </button>
          )}
        </>
      }
    >
      <Field label={t('item.taxCode')} error={err('defaultTaxCode')}>
        <Select value={code} onChange={(v) => { setCode(v); reset(); }} options={codeOptions} ariaLabel={t('item.taxCode')} />
      </Field>
      <Field label={t('item.revenueAccount')} error={err('revenueAccountId')}>
        <Select value={account} onChange={(v) => { setAccount(v); reset(); }} options={accountOptions} ariaLabel={t('item.revenueAccount')} />
      </Field>
      <Field label={t('item.field.category')} error={err('categoryId')}>
        <Select value={category} onChange={(v) => { setCategory(v); reset(); }} options={categoryOptions} ariaLabel={t('item.field.category')} />
      </Field>
      {general !== null && (
        <p className="item-bulk-error" role="alert">
          {refusalText(t, general)}
        </p>
      )}
      {dry !== null && (
        <dl className="item-bulk-dry" aria-live="polite">
          <dt>{t('item.bulkSet.changes')}</dt>
          <dd>{dry.changes.length}</dd>
          {dry.affected.draftLines + dry.affected.openQuoteOrderLines + dry.affected.templateLines > 0 && (
            <>
              <dt>{t('item.bulkSet.keepCode')}</dt>
              <dd>{dry.affected.draftLines + dry.affected.openQuoteOrderLines + dry.affected.templateLines}</dd>
            </>
          )}
          {set.revenueAccountId !== undefined && dry.affected.unissuedInvoiceLines > 0 && (
            <>
              <dt>{t('item.bulkSet.accountMoves')}</dt>
              <dd>{dry.affected.unissuedInvoiceLines}</dd>
            </>
          )}
        </dl>
      )}
    </Modal>
  );
}
