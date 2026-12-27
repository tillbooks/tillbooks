/**
 * sp-rep-editor (D240 US-E02.9): one claim line, added or edited while the claim is a draft.
 *
 * A control appears only where it can apply (DESIGN.md "Cognitive load" rule 2): a km or meal category
 * asks for the quantity (the category prices it, no VAT, sp-km-no-vat), every other one for the amount
 * and its Vorsteuer code; the own note (Eigenbeleg) only while no receipt is attached; the project only
 * when the book has one. What TILL knows it fills in (rule 1): today's date, and the category's default
 * VAT code, which stays a visible, editable choice.
 *
 * The receipt is filed through the shared `FileDrop` (`files_upload`), and its id rides the line write
 * as `receiptDocumentId`; the engine links it to the claim, so it also shows in the claim's Dateien.
 */
import { useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney } from '../../i18n';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { DateField } from '../../components/DateField';
import { FileDrop } from '../../components/FileDrop';
import { ErrorBanner, refusalText } from '../../components/states';
import { orEmptied } from '../../lib/emptied';
import { parseFrancsToMinor } from '../../lib/stockInput';
import { readFileAsUpload } from '../Files/model';
import { milliToInput, minorToInput, newKey, parseQuantity, type Category, type ClaimLine, type Option } from './model';

/** The tax choice the editor sends: 'none' books without VAT, else an input code. */
export const TAX_NONE = 'none';

export interface LineEditorProps {
  claimId: string;
  currency: string;
  categories: readonly Category[];
  taxCodes: readonly Option[];
  projects: readonly Option[];
  /** The line being edited; absent for a new line. */
  line?: ClaimLine;
  today: string;
  onSaved: () => void;
  onCancel: () => void;
}

export function LineEditor({ claimId, currency, categories, taxCodes, projects, line, today, onSaved, onCancel }: LineEditorProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const usable = useMemo(() => categories.filter((c) => !c.archived || c.id === line?.category), [categories, line]);
  const [date, setDate] = useState<string | null>(line?.expenseDate ?? today);
  const [category, setCategory] = useState(line?.category ?? '');
  const [amount, setAmount] = useState(line !== undefined && line.quantityMilli === null ? minorToInput(line.amountMinor) : '');
  const [quantity, setQuantity] = useState(line?.quantityMilli !== null && line?.quantityMilli !== undefined ? milliToInput(line.quantityMilli) : '');
  const [merchant, setMerchant] = useState(line?.merchant ?? '');
  const [description, setDescription] = useState(line?.description ?? '');
  const [ownNote, setOwnNote] = useState(line?.ownNote ?? '');
  const [tax, setTax] = useState<string>(line === undefined ? '' : line.taxCode ?? TAX_NONE);
  const [taxPicked, setTaxPicked] = useState(line !== undefined);
  const [projectId, setProjectId] = useState(line?.projectId ?? '');
  const [receipt, setReceipt] = useState<{ id: string; name: string } | null>(
    line?.receiptDocumentId !== null && line?.receiptDocumentId !== undefined ? { id: line.receiptDocumentId, name: '' } : null,
  );
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);

  const cat = usable.find((c) => c.id === category);
  const byUnit = cat !== undefined && cat.unit !== 'amount';
  // The category's default code, until the person picks one by hand (rule 1: inferred, visible, editable).
  const taxValue = taxPicked ? tax : cat?.defaultTaxCode !== null && cat?.defaultTaxCode !== undefined && taxCodes.some((c) => c.id === cat.defaultTaxCode) ? cat.defaultTaxCode : TAX_NONE;

  const amountMinor = parseFrancsToMinor(amount);
  const qty = parseQuantity(quantity);
  const complete = date !== null && cat !== undefined && (byUnit ? qty !== null : amountMinor !== null && amountMinor > 0);

  const attach = async (file: File) => {
    if (workspaceId === null) return;
    setError(null);
    const payload = await readFileAsUpload(file);
    const res = await client.call('files_upload', { workspaceId, ...payload, title: payload.filename, idempotencyKey: newKey() });
    if (isErr(res.body)) {
      setError(res.body);
      return;
    }
    const id = (res.body as { file?: { id?: string } }).file?.id;
    if (typeof id === 'string') setReceipt({ id, name: payload.filename });
  };

  const save = async () => {
    if (workspaceId === null || !complete || cat === undefined || date === null) return;
    setBusy(true);
    setError(null);
    const res = await client.call('expense_line_upsert', {
      workspaceId,
      claimId,
      line: {
        ...(line !== undefined ? { lineId: line.id } : {}),
        expenseDate: date,
        category: cat.id,
        ...(byUnit ? { quantity: qty } : { amountMinor, taxCode: taxValue === TAX_NONE ? null : taxValue }),
        // The engine keeps what an edit leaves out, so a field emptied here goes out as null.
        merchant: orEmptied(merchant.trim(), line?.merchant),
        description: orEmptied(description.trim(), line?.description),
        // A receipt attached now takes the place of the own note. A line that has both keeps the note, which is not shown.
        ownNote: receipt !== null && receipt.id === line?.receiptDocumentId ? undefined : orEmptied(receipt === null ? ownNote.trim() : null, line?.ownNote),
        receiptDocumentId: orEmptied(receipt?.id, line?.receiptDocumentId),
        projectId: orEmptied(projectId, line?.projectId),
      },
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(res.body)) {
      setError(res.body);
      return;
    }
    onSaved();
  };

  return (
    <form
      className="hr-line-editor"
      aria-label={line === undefined ? t('spesen.line.add') : t('spesen.line.edit')}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {error !== null && <ErrorBanner error={error} message={refusalText(t, error, { own: 'hr.error' })} />}
      <div className="form-line">
        <Field label={t('spesen.line.date')} size="date">
          <DateField value={date} onChange={setDate} ariaLabel={t('spesen.line.date')} />
        </Field>
        <Field label={t('spesen.line.category')}>
          <Select
            value={category}
            onChange={(v) => {
              setCategory(v);
              if (!taxPicked) setTax('');
            }}
            placeholder={t('spesen.line.categoryChoose')}
            options={usable.map((c) => ({ value: c.id, label: c.label }))}
            ariaLabel={t('spesen.line.category')}
          />
        </Field>
        {byUnit ? (
          <Field label={t(cat?.unit === 'km' ? 'spesen.line.km' : 'spesen.line.meals')} size="amount" info={cat?.unitPriceMinor !== null && cat?.unitPriceMinor !== undefined ? t('spesen.line.unitPrice', { price: formatMoney(cat.unitPriceMinor, currency) }) : undefined}>
            <input className="field" inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} />
          </Field>
        ) : (
          <Field label={t('spesen.line.amount', { currency: line?.currency ?? currency })} size="amount">
            <input className="field" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
        )}
        {!byUnit && taxCodes.length > 0 && (
          <Field label={t('spesen.line.tax')}>
            <Select
              value={taxValue}
              onChange={(v) => {
                setTaxPicked(true);
                setTax(v);
              }}
              options={[{ value: TAX_NONE, label: t('spesen.line.taxNone') }, ...taxCodes.map((c) => ({ value: c.id, label: c.label }))]}
              ariaLabel={t('spesen.line.tax')}
            />
          </Field>
        )}
      </div>
      <div className="form-line">
        <Field label={t('spesen.line.merchant')} size="name">
          <input className="field" value={merchant} onChange={(e) => setMerchant(e.target.value)} />
        </Field>
        <Field label={t('spesen.line.description')} size="name">
          <input className="field" value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        {projects.length > 0 && (
          <Field label={t('spesen.line.project')}>
            <Select
              value={projectId}
              onChange={setProjectId}
              options={[{ value: '', label: t('spesen.line.projectNone') }, ...projects.map((p) => ({ value: p.id, label: p.label }))]}
              ariaLabel={t('spesen.line.project')}
            />
          </Field>
        )}
      </div>
      <div className="form-line">
        {receipt === null ? (
          <>
            <FileDrop variant="button" label={t('spesen.line.attach')} disabled={busy} accept=".pdf,image/*" onFiles={(files) => { const f = files[0]; if (f !== undefined) void attach(f); }} />
            <Field label={t('spesen.line.ownNote')} size="name">
              <input className="field" value={ownNote} onChange={(e) => setOwnNote(e.target.value)} />
            </Field>
          </>
        ) : (
          <span className="hr-receipt">
            {t('spesen.line.receipt')}{receipt.name !== '' ? `: ${receipt.name}` : ''}
          </span>
        )}
      </div>
      <div className="form-line hr-editor-actions">
        <button type="button" className="btn btn--secondary" onClick={onCancel}>
          {t('spesen.reverseDialog.cancel')}
        </button>
        <button type="submit" className="btn btn--secondary" disabled={!complete || busy}>
          {t('spesen.line.save')}
        </button>
      </div>
    </form>
  );
}
