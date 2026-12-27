/**
 * The open claim row, layout A «Reiter mit Zeile» (the owner's pick of 25.11.2026,
 * `docs/planning/artifacts/ui-pass-2511/areas/spesen.js`): sp-list-lines, sp-rep-editor, sp-rep-history.
 *
 * It reads `expense_claim_get` and shows, in this order: why the claim came back (the return or reject reason),
 * the lines (date, category, the text with its warnings, Eigenbeleg and project under it, the amount with a foreign
 * receipt's own currency, the VAT code and the input VAT the engine reckoned, the receipt as a glyph), the total
 * line, the advance the engine offset, the booking behind a disclosure, the history, and the claim's decisions.
 * While the claim is a draft the person may write, it edits in place: add, edit, split and remove a line, then
 * Einreichen. The decisions (approve, return, reject, reimburse, reverse, discard, copy) come from the list
 * (`decisions`), which owns their dialogs; they sit here, under the lines they decide, and nowhere else.
 *
 * Person view settings: `spesen.line_vat` hides the VAT code and input VAT, `spesen.columns: all` adds the cost
 * centre and the project as columns. Every figure is the engine's integer Rappen; the only sum the page draws is
 * the input VAT of the total line, added from the lines' own `taxAmountMinor`.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, UNREADABLE_ANSWER, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate, formatMoney } from '../../i18n';
import { bookDayOf } from '../../lib/bookDay';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { EmptyState, ErrorBanner, Skeleton, refusalText } from '../../components/states';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { VOCABULARY, WarnTriangleGlyph } from '../../components/icons';
import { useMemberNames } from '../../lib/useMemberNames';
import { displayName } from '../../lib/displayName';
import { parseFrancsToMinor } from '../../lib/stockInput';
import { entryHref } from '../../lib/addresses';
import { LinkedFiles } from '../Files/LinkedFiles';
import { LineEditor, TAX_NONE } from './LineEditor';
import { newKey, parseClaim, parseHistory, type Category, type Claim, type ClaimLine, type HistoryRow, type Option } from './model';
import { historyText, warningText } from './words';

const AttachGlyph = VOCABULARY.attach.glyph;
const AddGlyph = VOCABULARY.add.glyph;

export interface ClaimDetailProps {
  claimId: string;
  categories: readonly Category[];
  /** The input VAT codes; `short` is the rate a line shows («8.1%»), `label` the long name on hover. */
  taxCodes: readonly Option[];
  projects: readonly Option[];
  costCenters?: readonly Option[];
  /** The person may write this claim's lines and submit it (`spesen.submit`). */
  canWrite: boolean;
  today: string;
  /** The claim moved (a line, a submit): the list re-reads its row. */
  onChanged: () => void;
  /** `spesen.line_vat`: the VAT code and the input VAT per line (default shown). */
  lineVat?: boolean;
  /** `spesen.columns: all`: the cost centre and the project as columns of the lines. */
  extraColumns?: boolean;
  /** The claim's decisions, built by the list that owns their dialogs. */
  decisions?: ReactNode;
}

export function ClaimDetail({
  claimId,
  categories,
  taxCodes,
  projects,
  costCenters = [],
  canWrite,
  today,
  onChanged,
  lineVat = true,
  extraColumns = false,
  decisions,
}: ClaimDetailProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const names = useMemberNames();
  const [claim, setClaim] = useState<Claim | null>(null);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [failed, setFailed] = useState<Err | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  // `null` closed, 'new' a new line, else the id of the line being edited or split.
  const [editing, setEditing] = useState<string | null>(null);
  const [splitting, setSplitting] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    const res = await client.call('expense_claim_get', { workspaceId, claimId });
    if (isErr(res.body)) {
      setFailed(res.body);
      return;
    }
    const raw = (res.body as { claim?: unknown }).claim;
    if (raw === null || typeof raw !== 'object') {
      setFailed(UNREADABLE_ANSWER);
      return;
    }
    setFailed(null);
    setClaim(parseClaim(raw as Record<string, unknown>));
    setHistory(parseHistory(res.body).length > 0 ? parseHistory(res.body) : parseHistory(raw));
  }, [client, workspaceId, claimId]);

  useEffect(() => {
    void load();
  }, [load]);

  const changed = useCallback(async () => {
    setEditing(null);
    setSplitting(null);
    await load();
    onChanged();
  }, [load, onChanged]);

  const write = useCallback(
    async (verb: string, input: Record<string, unknown>): Promise<boolean> => {
      if (workspaceId === null) return false;
      setError(null);
      setNotice(null);
      const res = await client.call(verb, { workspaceId, claimId, ...input, idempotencyKey: newKey() });
      if (isErr(res.body)) {
        setError(res.body);
        if (res.body.error === 'receipt_required' && Array.isArray(res.body.lineIds)) setMissing(new Set(res.body.lineIds.filter((x): x is string => typeof x === 'string')));
        return false;
      }
      setMissing(new Set());
      const warnings = (res.body as { warnings?: { code?: string }[] }).warnings ?? [];
      if (warnings.length > 0) setNotice(warnings.map((w) => warningText(t, String(w.code ?? ''))).join(' '));
      await changed();
      return true;
    },
    [client, workspaceId, claimId, changed, t],
  );

  // The decisions are the list's: a claim whose lines would not load can still be decided.
  if (failed !== null) {
    return (
      <div className="hr-claim-detail">
        <ErrorBanner context="read" error={failed} message={t('hr.error.load')} onRetry={() => void load()} />
        {decisions !== undefined && <div className="hr-acts">{decisions}</div>}
      </div>
    );
  }
  if (claim === null) return <Skeleton rows={2} />;

  const draft = claim.status === 'draft' && canWrite;
  const catLabel = new Map(categories.map((c) => [c.id, c.label]));
  const taxLong = new Map(taxCodes.map((c) => [c.id, c.label]));
  const taxShort = new Map(taxCodes.map((c) => [c.id, c.short ?? c.id]));
  const projectLabel = new Map(projects.map((p) => [p.id, p.label]));
  const centerLabel = new Map(costCenters.map((c) => [c.id, c.label]));
  const money = (minor: number) => formatMoney(minor, claim.currency);
  // A member's name, else the seat named by its kind ("Person 3"), never the raw id (class i).
  const actorName = (id: string): string => {
    const r = names.resolve(id);
    return r.resolved ? r.label : displayName(id, [], t).label;
  };

  const columns: DataTableColumn<ClaimLine>[] = [
    // At phone width a line reads as two lines (Hr.css `hr-ph`): the text and the amount, then the date with the
    // category and the receipt glyph; the VAT columns leave the phone row.
    {
      key: 'date',
      header: t('spesen.line.date'),
      render: (l) => (
        <span className="t-num" data-ph="c">
          {formatDate(l.expenseDate)}
          <span className="hr-ph-only"> · {catLabel.get(l.category) ?? l.category}</span>
        </span>
      ),
    },
    {
      key: 'category',
      header: t('spesen.line.category'),
      render: (l) => (
        <span className="hr-clip" title={catLabel.get(l.category) ?? l.category}>
          {catLabel.get(l.category) ?? l.category}
        </span>
      ),
    },
    {
      key: 'what',
      header: t('spesen.line.text'),
      fill: true,
      render: (l) => (
        <span className="hr-text" data-ph="a" title={[l.merchant, l.description].filter((x) => x !== null && x !== '').join(', ')}>
          <span>{[l.merchant, l.description].filter((x) => x !== null && x !== '').join(', ')}</span>
          {l.warnings.map((w) => (
            <span key={w} className="hr-warn">
              <WarnTriangleGlyph size={14} aria-hidden="true" />
              {warningText(t, w)}
            </span>
          ))}
          {missing.has(l.id) && (
            <span className="hr-warn">
              <WarnTriangleGlyph size={14} aria-hidden="true" />
              {t('spesen.line.receiptMissing')}
            </span>
          )}
          {l.ownNote !== null && <span className="hr-mute">{t('spesen.line.ownNoteOf', { note: l.ownNote })}</span>}
          {!extraColumns && l.projectId !== null && projectLabel.has(l.projectId) && <span className="hr-mute">{l.billable ? t('spesen.line.billable', { project: projectLabel.get(l.projectId) ?? '' }) : projectLabel.get(l.projectId)}</span>}
        </span>
      ),
    },
    {
      key: 'amount',
      header: t('spesen.line.amountHead'),
      numeric: true,
      render: (l) =>
        l.currency !== '' && l.currency !== claim.currency ? (
          <span data-ph="b">
            <span className="hr-mute" title={l.fxRate !== null ? t('spesen.line.rate', { rate: String(l.fxRate) }) : undefined}>
              {formatMoney(l.amountMinor, l.currency)}
            </span>{' '}
            {money(l.amountBaseMinor)}
          </span>
        ) : (
          <span data-ph="b">{money(l.amountBaseMinor)}</span>
        ),
    },
    ...(lineVat
      ? [
          {
            key: 'tax',
            header: t('spesen.line.tax'),
            render: (l: ClaimLine) =>
              l.taxCode === null ? (
                <span className="hr-mute">{t('spesen.line.taxShortNone')}</span>
              ) : (
                <span title={taxLong.get(l.taxCode) ?? l.taxCode}>{taxShort.get(l.taxCode) ?? l.taxCode}</span>
              ),
          },
          {
            key: 'vst',
            header: t('spesen.line.inputVat'),
            numeric: true,
            render: (l: ClaimLine) => (l.taxAmountMinor !== null && l.taxAmountMinor !== 0 ? money(l.taxAmountMinor) : <span className="hr-mute">–</span>),
          },
        ]
      : []),
    ...(extraColumns
      ? [
          { key: 'center', header: t('spesen.line.costCenter'), render: (l: ClaimLine) => (l.costCenterId === null ? '' : (centerLabel.get(l.costCenterId) ?? '')) },
          { key: 'project', header: t('spesen.line.project'), render: (l: ClaimLine) => (l.projectId === null ? '' : (projectLabel.get(l.projectId) ?? '')) },
        ]
      : []),
    {
      key: 'receipt',
      header: t('spesen.line.receipt'),
      headerHidden: true,
      render: (l) =>
        l.receiptDocumentId !== null ? (
          <span className="hr-glyph" data-ph="d" role="img" aria-label={t('spesen.line.receiptAttached')} title={t('spesen.line.receiptAttached')}>
            <AttachGlyph size={16} />
          </span>
        ) : l.ownNote !== null ? (
          <span className="hr-glyph" data-ph="d" role="img" aria-label={t('spesen.line.ownNoteShort')} title={t('spesen.line.ownNoteShort')}>
            <AttachGlyph size={16} />
          </span>
        ) : (
          <span className="hr-glyph hr-glyph--warn" data-ph="d" role="img" aria-label={t('spesen.line.receiptNone')} title={t('spesen.line.receiptNone')}>
            <WarnTriangleGlyph size={16} />
          </span>
        ),
    },
  ];

  const vatTotal = claim.lines.reduce((sum, l) => sum + (l.taxAmountMinor ?? 0), 0);
  const footer = [
    { key: 'what', content: t('spesen.line.total', { n: String(claim.lines.length) }) },
    ...(claim.totalBaseMinor !== null ? [{ key: 'amount', content: money(claim.totalBaseMinor) }] : []),
    ...(lineVat ? [{ key: 'vst', content: money(vatTotal) }] : []),
  ];

  const editLine = editing !== null && editing !== 'new' ? claim.lines.find((l) => l.id === editing) : undefined;
  const splitLine = splitting !== null ? claim.lines.find((l) => l.id === splitting) : undefined;
  const reason =
    claim.status === 'draft' && claim.returnReason !== null
      ? t('spesen.note.returned', { reason: claim.returnReason })
      : claim.status === 'rejected' && claim.rejectReason !== null
        ? t('spesen.note.rejected', { reason: claim.rejectReason })
        : null;
  const booked = claim.postedEntryId !== null || claim.reversalEntryId !== null;

  return (
    <div className="hr-claim-detail">
      {error !== null && (
        <ErrorBanner
          error={error}
          message={refusalText(t, error, {
            own: 'hr.error',
            params: { amount: typeof error.thresholdMinor === 'number' ? formatMoney(error.thresholdMinor, claim.currency) : '' },
          })}
        />
      )}
      {reason !== null && (
        <p className="hr-note hr-note--warn">
          <WarnTriangleGlyph size={16} aria-hidden="true" />
          <span>{reason}</span>
        </p>
      )}
      {notice !== null && <p className="hr-line">{notice}</p>}
      {claim.lines.length === 0 ? (
        draft && editing === null ? <EmptyState title={t('spesen.line.empty')} action={{ label: t('spesen.line.add'), onClick: () => setEditing('new') }} /> : null
      ) : (
        <DataTable
          columns={columns}
          rows={claim.lines}
          rowKey={(l) => l.id}
          caption={t('spesen.line.caption', { title: claim.title })}
          footer={footer}
          rowActions={
            draft
              ? (l) => [
                  { key: 'edit', label: t('spesen.line.edit'), onSelect: () => { setSplitting(null); setEditing(l.id); } },
                  ...(l.quantityMilli === null ? [{ key: 'split', label: t('spesen.line.split'), onSelect: () => { setEditing(null); setSplitting(l.id); } }] : []),
                  { key: 'delete', label: t('spesen.line.delete'), danger: true, onSelect: () => void write('expense_line_delete', { lineId: l.id }) },
                ]
              : undefined
          }
          rowActionsLabel={(l) => t('spesen.line.actions', { date: formatDate(l.expenseDate) })}
        />
      )}

      {claim.advanceOffsetMinor !== null && claim.advanceOffsetMinor > 0 && (
        <p className="hr-note">{t('spesen.note.advance', { amount: money(claim.advanceOffsetMinor) })}</p>
      )}

      {editing !== null && (
        <LineEditor
          key={editing}
          claimId={claim.id}
          currency={claim.currency}
          categories={categories}
          taxCodes={taxCodes}
          projects={projects}
          {...(editLine !== undefined ? { line: editLine } : {})}
          today={today}
          onSaved={() => void changed()}
          onCancel={() => setEditing(null)}
        />
      )}
      {splitLine !== undefined && (
        <SplitForm
          line={splitLine}
          currency={splitLine.currency}
          categories={categories}
          taxCodes={taxCodes}
          onCancel={() => setSplitting(null)}
          onSplit={(input) => void write('expense_line_split', { lineId: splitLine.id, ...input })}
        />
      )}

      {booked && (
        <details className="hr-history hr-booking">
          <summary>{t('spesen.col.entry')}</summary>
          <p className="hr-line">
            {claim.postedEntryId !== null && (
              <Link className="link-inline" to={entryHref(claim.postedEntryId)}>
                {t('spesen.booking.posted')}
              </Link>
            )}
            {claim.reversalEntryId !== null && (
              <>
                {' · '}
                <Link className="link-inline" to={entryHref(claim.reversalEntryId)}>
                  {t('spesen.booking.reversal')}
                </Link>
              </>
            )}
          </p>
        </details>
      )}

      {history.length > 0 && (
        <ol className="hr-hist" aria-label={t('spesen.history.title')}>
          {history.map((h, i) => (
            <li key={`${h.at}-${i}`}>
              <span className="t-num">{formatDate(bookDayOf(h.at))}</span> · {historyText(t, h.action)}
              {h.actor !== null ? `, ${actorName(h.actor)}` : ''}
              {h.reason !== null ? `: ${h.reason}` : ''}
            </li>
          ))}
        </ol>
      )}

      {((draft && editing === null && splitting === null && claim.lines.length > 0) || decisions !== undefined) && (
        <div className="hr-acts">
          {draft && editing === null && splitting === null && claim.lines.length > 0 && (
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setEditing('new')}>
                <AddGlyph size={16} />
                {t('spesen.line.add')}
              </button>
              <button type="button" className="btn btn--secondary" onClick={() => void write('expense_claim_submit', {})}>
                {t('spesen.action.submit')}
              </button>
            </>
          )}
          {decisions}
        </div>
      )}

      {workspaceId !== null && <LinkedFiles workspaceId={workspaceId} entityKind="expense_claim" entityId={claim.id} />}
    </div>
  );
}

interface SplitFormProps {
  line: ClaimLine;
  currency: string;
  categories: readonly Category[];
  taxCodes: readonly Option[];
  onCancel: () => void;
  onSplit: (input: { splitAmountMinor: number; category?: string; taxCode?: string }) => void;
}

/** sp-exp-split: part of a line moves to a new line with its own category and code. */
function SplitForm({ line, currency, categories, taxCodes, onCancel, onSplit }: SplitFormProps) {
  const t = useT();
  const [amount, setAmount] = useState('');
  const [category, setCategory] = useState(line.category);
  const [tax, setTax] = useState(line.taxCode ?? TAX_NONE);
  const minor = parseFrancsToMinor(amount);
  const ok = minor !== null && minor > 0 && minor < line.amountMinor;
  return (
    <form
      className="hr-line-editor"
      aria-label={t('spesen.line.split')}
      onSubmit={(e) => {
        e.preventDefault();
        if (ok && minor !== null) onSplit({ splitAmountMinor: minor, category, taxCode: tax });
      }}
    >
      <div className="form-line">
        <Field label={t('spesen.line.splitAmount', { currency })} size="amount">
          <input className="field" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label={t('spesen.line.category')}>
          <Select value={category} onChange={setCategory} options={categories.filter((c) => !c.archived && c.unit === 'amount').map((c) => ({ value: c.id, label: c.label }))} ariaLabel={t('spesen.line.category')} />
        </Field>
        {taxCodes.length > 0 && (
          <Field label={t('spesen.line.tax')}>
            <Select value={tax} onChange={setTax} options={[{ value: TAX_NONE, label: t('spesen.line.taxNone') }, ...taxCodes.map((c) => ({ value: c.id, label: c.label }))]} ariaLabel={t('spesen.line.tax')} />
          </Field>
        )}
        <button type="button" className="btn btn--secondary" onClick={onCancel}>
          {t('spesen.reverseDialog.cancel')}
        </button>
        <button type="submit" className="btn btn--secondary" disabled={!ok}>
          {t('spesen.line.split')}
        </button>
      </div>
    </form>
  );
}
