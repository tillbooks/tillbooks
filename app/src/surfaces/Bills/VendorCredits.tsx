/**
 * A49 (D237): the supplier credit notes, the Gutschriften tab of Kreditoren. Layout A: the list, and a
 * row opens in place with its set-offs and its acts.
 *
 *  - Erfassen: a drawer (`create_vendor_credit`). From a bill ("Gutschrift erfassen" on its row or under
 *    the drawer's Mehr) the bill is named (`correctsBillId`) and the engine takes the supplier, the code
 *    and the account from it; without a bill the supplier, the account and the code are asked.
 *    A bill with several lines lists them, and the person says what comes back per line; without a bill a credit on
 *    several accounts takes one row per account and code (D341).
 *    "Buchen" creates and posts in one act (`post_vendor_credit`); "Als Entwurf speichern" only drafts.
 *  - Buchen a draft, Verrechnen a posted credit with the open bills of the same supplier and currency
 *    (`apply_vendor_credit`), Rückzahlung to the ledger bank account (`refund_vendor_credit`), and
 *    Stornieren under Mehr (`void_vendor_credit`), asked first.
 *
 * Every figure is the engine's: the gross, what is applied, refunded and open. One key per act (D153).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan, CAP } from '../../lib/capabilities';
import { useT, formatDate, formatMoney } from '../../i18n';
import { DateField } from '../../components/DateField';
import { DataTable } from '../../components/DataTable';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { Select } from '../../components/Select';
import { Status, type StatusKind } from '../../components/Status';
import { OverflowMenu } from '../../components/OverflowMenu';
import { EmptyState, ErrorBanner } from '../../components/states';
import { useJustAdded, cutAt, useTableList, type TableColumn } from '../../components/TableList';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import { minorToInput, parseAmountToMinor, parseBill, parseBills, todayIso, type VendorBill } from './model';
import { parseCredits, type VendorCredit } from './kreditorenModel';
import { kreditorenErrorMessage } from './kreditorenErrors';
import { useLookups, type Lookups } from './useLookups';
import { convertMinor, parseRate } from '../../../../src/core/fx/rateMath.js';

/** `list_vendor_credits` stops here without saying so. */
const CREDITS_MAX = 1000;
/** An empty list that stays the same object between renders. */
const NONE: VendorCredit[] = [];

function creditStatusKind(credit: VendorCredit): StatusKind {
  if (credit.status === 'void') return 'inactive';
  if (credit.status === 'draft') return 'neutral';
  return credit.openMinor > 0 ? 'pending' : 'success';
}

function creditStatusWord(credit: VendorCredit): string {
  if (credit.status !== 'posted') return credit.status;
  return credit.openMinor > 0 ? 'open' : 'settled';
}

export interface VendorCreditsProps {
  workspaceId: string;
  /** A bill to credit (`?creditFor=`): the form opens with it named. */
  creditFor: string | null;
  onCreditForDone: () => void;
  /** A set-off moved the open amount of bills: the Kreditoren list re-reads. */
  onBillsChanged: () => void;
}

export function VendorCredits({ workspaceId, creditFor, onCreditForDone, onBillsChanged }: VendorCreditsProps) {
  const t = useT();
  const client = useClient();
  const canPost = useCan(CAP.post);
  const { lookups } = useLookups(workspaceId);
  const [credits, setCredits] = useState<VendorCredit[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [openRow, setOpenRow] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const seq = useRef(0);
  const load = useCallback(async () => {
    const mine = ++seq.current;
    setFailed(false);
    const response = await client.call('list_vendor_credits', { workspaceId });
    if (mine !== seq.current) return;
    const parsed = isErr(response.body) ? null : parseCredits(response.body);
    if (parsed === null) setFailed(true);
    setCredits(parsed ?? []);
  }, [client, workspaceId]);
  useEffect(() => {
    void load();
  }, [load]);

  const changed = useCallback(() => {
    void load();
    onBillsChanged();
  }, [load, onBillsChanged]);

  const columns = useMemo<TableColumn<VendorCredit>[]>(
    () => [
      { key: 'date', header: t('bills.column.billDate'), kind: 'date', value: (c) => c.creditDate },
      { key: 'vendor', name: true, header: t('bills.vendor'), value: (c) => c.vendorName ?? t('bills.unknownVendor') },
      { key: 'reference', header: t('bills.credit.number'), value: (c) => c.vendorReference },
      { key: 'gross', header: t('bills.column.gross'), kind: 'amount', value: (c) => ({ minor: c.grossMinor, currency: c.currency }) },
      { key: 'open', header: t('bills.column.open'), kind: 'amount', value: (c) => (c.status === 'posted' ? { minor: c.openMinor, currency: c.currency } : null) },
      {
        key: 'status',
        header: t('bills.column.status'),
        kind: 'status',
        value: (c) => t(`bills.credit.status.${creditStatusWord(c)}`),
        render: (c) => <Status kind={creditStatusKind(c)} label={t(`bills.credit.status.${creditStatusWord(c)}`)} />,
      },
    ],
    [t],
  );
  const rows = credits ?? NONE;
  const list = useTableList<VendorCredit>({ id: 'vendor-credits', name: t('bills.tabs.credits'), columns, rows, rowKey: (c) => c.id, loads: cutAt(rows.length, CREDITS_MAX), defaultSort: { key: 'date', dir: 'desc' } });
  // The one just recorded is opened: a filter of the heads must not keep it out of sight.
  const recorded = useJustAdded(list);

  return (
    <div className="bills-subview">
      <div className="bills-subview-bar">
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          disabled={!canPost}
          title={canPost ? undefined : t('bills.needsPostRight')}
          onClick={() => setCreating(true)}
        >
          {t('bills.credit.new')}
        </button>
      </div>
      {failed && <ErrorBanner message={t('bills.error.transport')} onRetry={() => void load()} />}
      {!failed && (
        <DataTable
          list={list}
          caption={t('bills.credit.caption')}
          loading={credits === null}
          skeletonRows={3}
          rowClassName={(c) => (c.status === 'void' ? 'bills-row--void' : undefined)}
          expand={{
            render: (credit) => (
              <CreditDetail
                key={credit.id}
                workspaceId={workspaceId}
                credit={credit}
                lookups={lookups}
                canPost={canPost}
                onChanged={changed}
              />
            ),
            label: (c) => t('bills.credit.open', { ref: c.vendorReference ?? formatDate(c.creditDate) }),
            openKey: openRow,
            onOpenChange: setOpenRow,
          }}
          emptyState={<EmptyState title={t('bills.credit.empty')} action={canPost ? { label: t('bills.credit.new'), onClick: () => setCreating(true) } : undefined} />}
        />
      )}
      {(creating || creditFor !== null) && (
        <CreditForm
          workspaceId={workspaceId}
          correctsBillId={creditFor}
          lookups={lookups}
          onClose={() => {
            setCreating(false);
            onCreditForDone();
          }}
          onSaved={(id) => {
            setCreating(false);
            onCreditForDone();
            recorded(id);
            setOpenRow(id);
            changed();
          }}
        />
      )}
    </div>
  );
}

/** The key of the first row: the form's own amount, account and code. */
const FIRST_ROW = 'first';

/** One row of a credit on several accounts. The first row is the form's own amount, account and code. */
interface Row {
  key: string;
  amount: string;
  accountId: string;
  taxCode: string;
}

/** A line of the corrected bill, as `get_vendor_bill` lists it. */
interface BillLine {
  position: number;
  name: string;
  grossMinor: number;
}

function readBillLines(raw: unknown, accountName: (id: string) => string): BillLine[] {
  return (Array.isArray(raw) ? raw : []).flatMap((value) => {
    const l = value as { position?: unknown; text?: unknown; accountId?: unknown; grossMinor?: unknown };
    if (typeof l.position !== 'number' || typeof l.grossMinor !== 'number') return [];
    const text = typeof l.text === 'string' && l.text !== '' ? l.text : accountName(typeof l.accountId === 'string' ? l.accountId : '');
    return [{ position: l.position, name: text, grossMinor: l.grossMinor }];
  });
}

// --- the form ------------------------------------------------------------------------------------------

interface CreditFormProps {
  workspaceId: string;
  correctsBillId: string | null;
  lookups: Lookups;
  onClose: () => void;
  onSaved: (creditId: string) => void;
}

function CreditForm({ workspaceId, correctsBillId, lookups, onClose, onSaved }: CreditFormProps) {
  const t = useT();
  const client = useClient();
  const canPost = useCan(CAP.post);
  const [bill, setBill] = useState<VendorBill | null>(null);
  const [vendorId, setVendorId] = useState('');
  const [creditDate, setCreditDate] = useState(todayIso());
  const [amount, setAmount] = useState('');
  const [accountId, setAccountId] = useState('');
  const [taxCode, setTaxCode] = useState('');
  const [reference, setReference] = useState('');
  const [text, setText] = useState('');
  const [rawBillLines, setRawBillLines] = useState<unknown>(null);
  const [back, setBack] = useState<Record<number, string>>({});
  const [rows, setRows] = useState<Row[]>([]);
  const [currency, setCurrency] = useState('');
  const [fxRate, setFxRate] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Err | null>(null);
  // One key for the act of recording this credit note; the created draft is remembered, so a "Buchen"
  // whose post was refused posts THAT draft on the retry instead of creating a second one.
  const [createKey] = useState(() => crypto.randomUUID());
  const [postKey] = useState(() => crypto.randomUUID());
  const created = useRef<string | null>(null);

  useEffect(() => {
    if (correctsBillId === null) return undefined;
    let live = true;
    void client.call('get_vendor_bill', { workspaceId, vendorBillId: correctsBillId }).then((response) => {
      if (!live || isErr(response.body)) return;
      const read = parseBill((response.body as { vendorBill?: unknown }).vendorBill);
      setBill(read);
      // The lines stand beside the bill in the answer, not in it.
      setRawBillLines((response.body as { lines?: unknown }).lines ?? null);
      if (read !== null) setVendorId(read.vendorId);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, correctsBillId]);

  const amountMinor = parseAmountToMinor(amount);
  const fromBill = correctsBillId !== null;
  // US-D00.14a: a bill booked on several accounts does not say which one the credit reduces: the engine names them.
  const [billAccounts, setBillAccounts] = useState<{ accountId: string; number: string | null }[]>([]);
  // D341: a bill with several lines is credited line by line, so nobody has to know its accounts and codes. A bill whose
  // cost or code was corrected since no longer sits where its lines say, and is asked about as before.
  const billLines = useMemo(() => {
    if (bill === null || bill.corrected === true) return [];
    const read = readBillLines(rawBillLines, (id) => lookups.expenseAccounts.find((a) => a.id === id)?.name ?? '');
    return read.length > 1 ? read : [];
  }, [bill, rawBillLines, lookups]);
  const byLine = billLines.length > 0;
  const backMinor = billLines.map((l) => ({ line: l, minor: parseAmountToMinor(back[l.position] ?? '') ?? 0 }));
  const taken = backMinor.filter((b) => b.minor > 0);
  const whole = byLine && backMinor.every((b) => b.minor === Math.abs(b.line.grossMinor));
  const readRows = rows.map((row) => ({ ...row, amountMinor: parseAmountToMinor(row.amount) }));
  // What the whole note comes to, shown as soon as it is more than the one amount in the form.
  const totalMinor = byLine
    ? taken.reduce((n, b) => n + b.minor, 0)
    : rows.length > 0
      ? (amountMinor ?? 0) + readRows.reduce((n, row) => n + (row.amountMinor ?? 0), 0)
      : null;
  const usedCurrency = fromBill ? (bill?.currency ?? lookups.baseCurrency) : currency === '' ? lookups.baseCurrency : currency;
  const foreign = usedCurrency !== lookups.baseCurrency;
  const askRate = foreign && (!fromBill || failure?.error === 'needs_fx_rate' || fxRate !== '');
  // The rate on file stands in the field until a person types another one: it is the one the engine books at.
  const [rateOnFile, setRateOnFile] = useState('');
  useEffect(() => {
    setRateOnFile('');
    if (fromBill || !foreign || creditDate === '') return undefined;
    let live = true;
    void client.call('get_exchange_rate', { workspaceId, currency: usedCurrency, date: creditDate }).then((response) => {
      const rate = isErr(response.body) ? undefined : (response.body as { rate?: unknown }).rate;
      if (live && typeof rate === 'string') setRateOnFile(rate);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, fromBill, foreign, usedCurrency, creditDate]);
  const shownRate = fxRate !== '' ? fxRate : rateOnFile;
  const rateScaled = foreign ? parseRate(fromBill && fxRate === '' ? (bill?.fxRate ?? '') : shownRate) : null;
  const totalBase = totalMinor === null || rateScaled === null ? null : convertMinor(totalMinor, rateScaled);
  const complete =
    creditDate !== '' &&
    (byLine
      ? taken.length > 0
      : amountMinor !== null &&
        amountMinor > 0 &&
        (fromBill
          ? bill !== null && (billAccounts.length === 0 || accountId !== '')
          : vendorId !== '' && accountId !== '' && taxCode !== '' && readRows.every((row) => (row.amountMinor ?? 0) > 0 && row.accountId !== '' && row.taxCode !== '')));

  /** What is credited: the whole bill, some of its lines, one amount, or one row per account and code. */
  const credited = (): Record<string, unknown> => {
    if (byLine) return whole ? { correctsBillId, amountMinor: bill?.grossMinor } : { correctsBillId, lines: taken.map((b) => ({ billLine: b.line.position, amountMinor: b.minor })) };
    if (fromBill) return { correctsBillId, amountMinor, ...(accountId === '' ? {} : { expenseAccountId: accountId }) };
    if (rows.length === 0) return { vendorId, amountMinor, expenseAccountId: accountId, taxCode };
    return { vendorId, lines: [{ amountMinor, accountId, taxCode }, ...readRows.map((row) => ({ amountMinor: row.amountMinor, accountId: row.accountId, taxCode: row.taxCode }))] };
  };
  // With a second row the form's own amount, account and code become row 1 of the same grid.
  const gridRows: Row[] = rows.length === 0 ? [] : [{ key: FIRST_ROW, amount, accountId, taxCode }, ...rows];
  const changeRow = (key: string, change: Partial<Row>) => {
    if (key !== FIRST_ROW) {
      setRows((prev) => prev.map((row) => (row.key === key ? { ...row, ...change } : row)));
      return;
    }
    if (change.amount !== undefined) setAmount(change.amount);
    if (change.accountId !== undefined) setAccountId(change.accountId);
    if (change.taxCode !== undefined) setTaxCode(change.taxCode);
  };
  const removeRow = (key: string) => {
    const next = rows[0];
    if (key === FIRST_ROW && next !== undefined) {
      setAmount(next.amount);
      setAccountId(next.accountId);
      setTaxCode(next.taxCode);
    }
    setRows((prev) => (key === FIRST_ROW ? prev.slice(1) : prev.filter((row) => row.key !== key)));
  };

  const save = async (post: boolean) => {
    if (!complete) return;
    setBusy(true);
    setFailure(null);
    let id = created.current;
    if (id === null) {
      const response = await client.call('create_vendor_credit', {
        workspaceId,
        creditDate,
        ...credited(),
        ...(foreign && !fromBill ? { currency: usedCurrency } : {}),
        ...(foreign && fxRate.trim() !== '' ? { fxRate: fxRate.trim() } : {}),
        ...(reference.trim() === '' ? {} : { vendorReference: reference.trim() }),
        ...(text.trim() === '' ? {} : { text: text.trim() }),
        idempotencyKey: createKey,
      });
      if (isErr(response.body)) {
        setBusy(false);
        setFailure(response.body);
        const named = (response.body as { accounts?: unknown }).accounts;
        if (response.body.error === 'needs_account' && Array.isArray(named)) setBillAccounts(named as { accountId: string; number: string | null }[]);
        return;
      }
      id = (response.body as { vendorCreditId?: unknown }).vendorCreditId as string;
      created.current = id;
    }
    if (post) {
      const posted = await client.call('post_vendor_credit', { workspaceId, vendorCreditId: id, idempotencyKey: postKey });
      if (isErr(posted.body)) {
        setBusy(false);
        setFailure(posted.body);
        return;
      }
    }
    setBusy(false);
    onSaved(id);
  };

  const showCurrency = !fromBill && lookups.otherCurrencies.length > 0;
  const accountLabel = (named: { accountId: string; number: string | null }): string => {
    const known = lookups.expenseAccounts.find((a) => a.id === named.accountId);
    return known === undefined ? (named.number ?? named.accountId) : `${known.number} ${known.name}`;
  };

  const footer = (
    <>
      <button type="button" className="btn btn--ghost" disabled={busy || !complete || !canPost} onClick={() => void save(false)}>
        {t('bills.saveDraft')}
      </button>
      <button type="button" className="btn btn--primary" disabled={busy || !complete || !canPost} onClick={() => void save(true)}>
        {t('bills.post')}
      </button>
    </>
  );

  return (
    <DetailDrawer open onClose={onClose} title={t('bills.credit.new')} closeLabel={t('bills.close')} footer={footer}>
      {failure !== null && <ErrorBanner error={failure} message={kreditorenErrorMessage(t, failure)} />}
      <div className="bill-form form-stack">
        {fromBill ? (
          <p className="bill-frozen">
            {bill === null
              ? t('bills.credit.forBillLoading')
              : t(byLine ? 'bills.credit.forBillLines' : billAccounts.length > 0 ? 'bills.credit.forBillAccount' : 'bills.credit.forBill', {
                  ref: bill.vendorReference ?? bill.id,
                  vendor: bill.vendorName ?? '',
                  gross: formatMoney(bill.grossMinor, bill.currency),
                })}
          </p>
        ) : (
          <Field label={t('bills.vendor')}>
            <Select
              value={vendorId}
              onChange={setVendorId}
              placeholder={t('bills.chooseVendor')}
              options={lookups.vendors.map((v) => ({ value: v.id, label: v.name }))}
              ariaLabel={t('bills.vendor')}
            />
          </Field>
        )}
        <div className="bill-pair">
          <Field label={t('bills.credit.date')} id="credit-date">
            <DateField draft value={creditDate || null} onChange={(iso) => setCreditDate(iso ?? '')} />
          </Field>
          <Field label={t('bills.credit.number')} id="credit-reference">
            <input className="field" value={reference} maxLength={120} onChange={(event) => setReference(event.target.value)} />
          </Field>
        </div>
        {byLine ? (
          <div className="credit-lines" role="group" aria-labelledby="credit-lines-label">
            <div className="credit-lines-head">
              <span id="credit-lines-label" className="label">
                {t('bills.credit.back')}
              </span>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setBack(Object.fromEntries(billLines.map((l) => [l.position, minorToInput(Math.abs(l.grossMinor))])))}>
                {t('bills.credit.whole')}
              </button>
            </div>
            <ul className="bills-detail-list">
              {billLines.map((l) => (
                <li key={l.position}>
                  <span className="credit-line-name">{l.name}</span>
                  <span className="t-money">{formatMoney(l.grossMinor, usedCurrency)}</span>
                  <input
                    className="field t-num bills-amount-input"
                    inputMode="decimal"
                    aria-label={t('bills.credit.backOf', { name: l.name })}
                    value={back[l.position] ?? ''}
                    onChange={(event) => setBack((prev) => ({ ...prev, [l.position]: event.target.value }))}
                  />
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <div className={showCurrency && rows.length === 0 ? 'bill-pair' : undefined}>
            {rows.length === 0 && (
              <Field label={t('bills.credit.amount')} id="credit-amount">
                <input className="field t-num" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
              </Field>
            )}
            {showCurrency && (
              <Field label={t('bills.currency')}>
                <Select
                  value={usedCurrency}
                  onChange={setCurrency}
                  options={[lookups.baseCurrency, ...lookups.otherCurrencies].map((c) => ({ value: c, label: c }))}
                  ariaLabel={t('bills.currency')}
                />
              </Field>
            )}
          </div>
        )}
        {billAccounts.length > 0 && (
          <Field label={t('bills.expenseAccount')}>
            <Select
              value={accountId}
              onChange={setAccountId}
              placeholder={t('bills.chooseAccount')}
              options={billAccounts.map((a) => ({ value: a.accountId, label: accountLabel(a) }))}
              ariaLabel={t('bills.expenseAccount')}
            />
          </Field>
        )}
        {!fromBill && rows.length === 0 && (
          <div className="bill-pair">
            <Field label={t('bills.expenseAccount')}>
              <Select
                value={accountId}
                onChange={setAccountId}
                placeholder={t('bills.chooseAccount')}
                options={lookups.expenseAccounts.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }))}
                ariaLabel={t('bills.expenseAccount')}
              />
            </Field>
            <Field label={t('bills.vatCode')}>
              <Select
                value={taxCode}
                onChange={setTaxCode}
                placeholder={t('bills.chooseVat')}
                options={[{ value: 'none', label: t('bills.noVat') }, ...lookups.taxCodes.map((c) => ({ value: c.code, label: c.label }))]}
                ariaLabel={t('bills.vatCode')}
              />
            </Field>
          </div>
        )}
        {gridRows.map((row, i) => (
          <div key={row.key} className={i === 0 ? 'credit-row credit-row-first' : 'credit-row'} role="group" aria-label={t('bills.credit.row', { number: i + 1 })}>
            {i === 0 && (
              <span className="label" aria-hidden="true">
                {t('bills.expenseAccount')}
              </span>
            )}
            <Select
              value={row.accountId}
              onChange={(id) => changeRow(row.key, { accountId: id })}
              placeholder={t('bills.chooseAccount')}
              options={lookups.expenseAccounts.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }))}
              ariaLabel={t('bills.credit.rowAccount', { number: i + 1 })}
            />
            {i === 0 && (
              <>
                <span className="label" aria-hidden="true">{`${t('bills.credit.amount')} (${usedCurrency})`}</span>
                <span className="label" aria-hidden="true">
                  {t('bills.vatCode')}
                </span>
              </>
            )}
            <input
              className="field t-num"
              inputMode="decimal"
              aria-label={t('bills.credit.rowAmount', { number: i + 1 })}
              value={row.amount}
              onChange={(event) => changeRow(row.key, { amount: event.target.value })}
            />
            <Select
              value={row.taxCode}
              onChange={(code) => changeRow(row.key, { taxCode: code })}
              placeholder={t('bills.chooseVat')}
              options={[{ value: 'none', label: t('bills.noVat') }, ...lookups.taxCodes.map((c) => ({ value: c.code, label: c.label }))]}
              ariaLabel={t('bills.credit.rowVat', { number: i + 1 })}
            />
            <IconButton icon="remove" small name={t('bills.credit.rowRemove', { number: i + 1 })} context={t('bills.credit.new')} onClick={() => removeRow(row.key)} />
          </div>
        ))}
        {!fromBill && (
          <div className="credit-row-add">
            <IconButton icon="add" small name={t('bills.credit.rowAdd')} context={t('bills.credit.new')} onClick={() => setRows((prev) => [...prev, { key: crypto.randomUUID(), amount: '', accountId: '', taxCode }])} />
          </div>
        )}
        {askRate && (
          <Field label={t('bills.fxRate', { currency: usedCurrency, base: lookups.baseCurrency })} id="credit-rate">
            <input className="field t-num" inputMode="decimal" value={shownRate} onChange={(event) => setFxRate(event.target.value)} />
          </Field>
        )}
        <Field label={t('bills.credit.text')} id="credit-text">
          <input className="field" value={text} maxLength={500} onChange={(event) => setText(event.target.value)} />
        </Field>
        {totalMinor !== null && (
          <p className="credit-total" aria-live="polite">
            <span>{t('bills.reports.total')}</span>
            <strong className="t-money">{formatMoney(totalMinor, usedCurrency)}</strong>
            {totalBase !== null && <span className="t-money credit-total-base">{formatMoney(totalBase, lookups.baseCurrency)}</span>}
          </p>
        )}
      </div>
    </DetailDrawer>
  );
}

// --- one credit, opened ----------------------------------------------------------------------------------

type Act = 'apply' | 'refund' | 'void';

interface CreditDetailProps {
  workspaceId: string;
  credit: VendorCredit;
  lookups: Lookups;
  canPost: boolean;
  onChanged: () => void;
}

function CreditDetail({ workspaceId, credit, lookups, canPost, onChanged }: CreditDetailProps) {
  const t = useT();
  const canPay = useCan(CAP.pay);
  const canCancel = useCan(CAP.cancelBookings);
  const client = useClient();
  const askReason = useAskReason();
  const [act, setAct] = useState<Act | null>(null);
  const [actKey, setActKey] = useState(() => crypto.randomUUID());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Err | null>(null);
  const [bills, setBills] = useState<VendorBill[] | null>(null);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [refund, setRefund] = useState(minorToInput(credit.openMinor));
  const [bankId, setBankId] = useState('');
  const [refundDate, setRefundDate] = useState(todayIso());
  const [arrived, setArrived] = useState('');
  const [reason, setReason] = useState('');
  const bank = bankId !== '' ? bankId : (lookups.bankLedgers[0]?.id ?? '');

  const begin = (next: Act) => {
    setAct(next);
    setFailure(null);
    setActKey(crypto.randomUUID());
  };

  // The open bills of this supplier in the credit's currency: the only ones a set-off may name.
  useEffect(() => {
    if (act !== 'apply') return undefined;
    let live = true;
    void client.call('list_vendor_bills', { workspaceId, vendorId: credit.vendorId, status: 'posted' }).then((response) => {
      if (!live) return;
      const view = isErr(response.body) ? null : parseBills(response.body);
      setBills((view?.bills ?? []).filter((b) => b.openMinor > 0 && b.currency === credit.currency && (b.liveBatchId ?? null) === null));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, credit.vendorId, credit.currency, act]);

  const applications = useMemo(
    () =>
      Object.entries(amounts)
        .map(([vendorBillId, text]) => ({ vendorBillId, amountMinor: parseAmountToMinor(text) }))
        .filter((a): a is { vendorBillId: string; amountMinor: number } => a.amountMinor !== null && a.amountMinor > 0),
    [amounts],
  );
  const refundMinor = parseAmountToMinor(refund);
  const arrivedMinor = parseAmountToMinor(arrived);
  const foreign = credit.baseGrossMinor !== null;

  const run = async (action: 'post_vendor_credit' | 'apply_vendor_credit' | 'refund_vendor_credit' | 'void_vendor_credit', input: Record<string, unknown>) => {
    setBusy(true);
    setFailure(null);
    const response = await client.call(action, { workspaceId, vendorCreditId: credit.id, ...input, idempotencyKey: actKey });
    setBusy(false);
    if (isErr(response.body)) {
      setFailure(response.body);
      return;
    }
    // The list re-reads the credit, and the Kreditoren list the bills a set-off moved.
    setAct(null);
    setActKey(crypto.randomUUID());
    onChanged();
  };

  const billName = (id: string) => bills?.find((b) => b.id === id)?.vendorReference ?? id;
  const why = askReason ? optionalReason(reason) : undefined;

  return (
    <div className="bills-detail">
      {credit.lines.length > 0 && (
        <ul className="bills-detail-list" aria-label={t('bills.credit.lines')}>
          {credit.lines.map((l, i) => (
            <li key={i}>
              <span>{l.text ?? lookups.expenseAccounts.find((a) => a.id === l.accountId)?.name ?? ''}</span>
              <span className="t-dim">{l.taxCode === 'none' ? t('bills.noVat') : l.taxCode}</span>
              <span className="t-money">{formatMoney(l.grossMinor, credit.currency)}</span>
            </li>
          ))}
        </ul>
      )}
      {credit.baseGrossMinor !== null && credit.fxRate !== null && (
        <p className="bills-detail-line">
          {t('bills.panel.amountFx', { amount: formatMoney(credit.grossMinor, credit.currency), rate: credit.fxRate, base: formatMoney(credit.baseGrossMinor, lookups.baseCurrency) })}
        </p>
      )}
      {credit.applications.length > 0 && (
        <ul className="bills-detail-list" aria-label={t('bills.credit.applications')}>
          {credit.applications.map((a) => (
            <li key={a.id}>
              <span className="t-num">{formatDate(a.date)}</span>
              <span>{t('bills.credit.appliedTo', { ref: billName(a.vendorBillId) })}</span>
              <span className="t-money">{formatMoney(a.amountMinor, credit.currency)}</span>
            </li>
          ))}
        </ul>
      )}
      {credit.refundedMinor > 0 && (
        <p className="bills-detail-line">
          {t('bills.credit.refunded')} <span className="t-money">{formatMoney(credit.refundedMinor, credit.currency)}</span>
        </p>
      )}
      {failure !== null && <ErrorBanner error={failure} message={kreditorenErrorMessage(t, failure)} />}

      {act === 'apply' && (
        <div className="bill-void-confirm" role="group" aria-label={t('bills.credit.apply')}>
          {bills === null ? null : bills.length === 0 ? (
            <p className="bill-void-question">{t('bills.credit.noOpenBills')}</p>
          ) : (
            <ul className="bills-detail-list">
              {bills.map((b) => (
                <li key={b.id}>
                  <span>{b.vendorReference ?? b.id}</span>
                  <span className="t-money">{formatMoney(b.openMinor, b.currency)}</span>
                  <input
                    className="field t-num bills-amount-input"
                    inputMode="decimal"
                    aria-label={t('bills.credit.applyAmount', { ref: b.vendorReference ?? b.id })}
                    value={amounts[b.id] ?? ''}
                    placeholder={minorToInput(Math.min(b.openMinor, credit.openMinor))}
                    onChange={(event) => setAmounts((prev) => ({ ...prev, [b.id]: event.target.value }))}
                  />
                </li>
              ))}
            </ul>
          )}
          <span className="bill-fix-acts">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAct(null)}>
              {t('bills.voidConfirm.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={busy || applications.length === 0}
              onClick={() => void run('apply_vendor_credit', { applications })}
            >
              {t('bills.credit.applyAction')}
            </button>
          </span>
        </div>
      )}

      {act === 'refund' && (
        <div className="bill-void-confirm" role="group" aria-label={t('bills.credit.refund')}>
          <div className="bill-pair">
            <Field label={t('bills.credit.refundAmount')} id={`credit-refund-${credit.id}`}>
              <input className="field t-num" inputMode="decimal" value={refund} onChange={(event) => setRefund(event.target.value)} />
            </Field>
            <Field label={t('bills.credit.refundDate')} id={`credit-refund-date-${credit.id}`}>
              <DateField draft value={refundDate || null} onChange={(iso) => setRefundDate(iso ?? '')} />
            </Field>
          </div>
          {foreign && (
            <Field label={t('bills.credit.arrived', { currency: lookups.baseCurrency })} id={`credit-arrived-${credit.id}`}>
              <input className="field t-num" inputMode="decimal" value={arrived} onChange={(event) => setArrived(event.target.value)} />
            </Field>
          )}
          <Field label={t('bills.credit.bank')}>
            <Select
              value={bank}
              onChange={setBankId}
              placeholder={t('bills.chooseAccount')}
              options={lookups.bankLedgers.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }))}
              ariaLabel={t('bills.credit.bank')}
            />
          </Field>
          <span className="bill-fix-acts">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAct(null)}>
              {t('bills.voidConfirm.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={busy || refundMinor === null || refundMinor <= 0 || bank === '' || refundDate === '' || (foreign && arrived.trim() !== '' && (arrivedMinor ?? 0) <= 0)}
              onClick={() => void run('refund_vendor_credit', { amountMinor: refundMinor, bankAccountId: bank, date: refundDate, ...(foreign && arrivedMinor !== null ? { arrivedBaseMinor: arrivedMinor } : {}) })}
            >
              {t('bills.credit.refundAction')}
            </button>
          </span>
        </div>
      )}

      {act === 'void' && (
        <div className="bill-void-confirm" role="group" aria-labelledby={`credit-void-${credit.id}`}>
          <p id={`credit-void-${credit.id}`} className="bill-void-question">
            {credit.status === 'draft' ? t('bills.credit.discardQuestion') : t('bills.credit.voidQuestion')}
          </p>
          {askReason && (
            <Field label={t('bills.voidConfirm.reason')} id={`credit-void-reason-${credit.id}`}>
              <input className="field" value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
            </Field>
          )}
          <span className="bill-fix-acts">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setAct(null)}>
              {t('bills.voidConfirm.cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger btn--sm"
              disabled={busy}
              onClick={() => void run('void_vendor_credit', why === undefined ? {} : { reason: why })}
            >
              {credit.status === 'draft' ? t('bills.voidConfirm.discardAction') : t('bills.voidConfirm.voidAction')}
            </button>
          </span>
        </div>
      )}

      {act === null && credit.status !== 'void' && (
        <div className="bills-detail-acts">
          {credit.status === 'draft' && (
            <button type="button" className="btn btn--primary btn--sm" disabled={busy || !canPost} onClick={() => void run('post_vendor_credit', {})}>
              {t('bills.post')}
            </button>
          )}
          {credit.status === 'posted' && credit.openMinor > 0 && (
            <>
              <button type="button" className="btn btn--secondary btn--sm" disabled={!canPay} onClick={() => begin('apply')}>
                {t('bills.credit.apply')}
              </button>
              <button type="button" className="btn btn--ghost btn--sm" disabled={!canPost} onClick={() => begin('refund')}>
                {t('bills.credit.refund')}
              </button>
            </>
          )}
          <OverflowMenu
            label={t('bills.credit.more')}
            items={[
              {
                key: 'void',
                label: credit.status === 'draft' ? t('bills.discard') : t('bills.void'),
                onSelect: () => begin('void'),
                danger: true,
                disabled: !canPost || (credit.status !== 'draft' && !canCancel),
              },
            ]}
          />
        </div>
      )}
    </div>
  );
}
