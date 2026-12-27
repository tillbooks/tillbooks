/**
 * D243 R04, the Kasse tab «Verkauf» (layout A): the quick sale on top (an item or a free amount per line, the
 * rate per line, the tender, what was given and the change, the receipt preview) and the day's sales below as a
 * list with a row detail (refund, void, reprint as copy). Shown only when `pos.enabled` is on; the coordinator
 * wires it into the Kasse shell.
 *
 * Money is the engine's: the screen adds the typed line prices to show the total and the change before the sale,
 * and everything it shows after the sale (the VAT per rate, the receipt) comes back from `pos_sale_post`.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { refusalText } from '../../../components/states/refusalText';

import { useI18n, formatMoney } from '../../../i18n';
import { useClient } from '../../../lib/client-context';
import { isErr } from '../../../lib/client';
import { useBookCurrency } from '../useBookCurrency';
import { useOneWrite } from '../useOneWrite';
import { CAP, useCan } from '../../../lib/capabilities';
import { useWorkspaceId } from '../../../app/workspace';
import { IconButton } from '../../../components/IconButton';
import { DataTable } from '../../../components/DataTable';
import { useTableList, type TableColumn } from '../../../components/TableList';
import { KasseAmount } from '../Kassenbuch/KasseAmount';
import { Select } from '../../../components/Select';
import './Verkauf.css';

type Tender = 'cash' | 'card' | 'twint';

interface DraftLine {
  key: number;
  itemId: string | null;
  description: string;
  quantity: string;
  price: string;
  taxCode: string;
}

interface ItemDto {
  id: string;
  name: string;
  defaultUnitPriceMinor?: number;
  defaultTaxCode?: string | null;
}

interface SaleLineDto {
  lineId: string;
  description: string;
  quantityMilli: number;
  amountMinor: number;
  taxCode: string | null;
  rateBp: number | null;
  refundableQuantityMilli: number;
}

export interface SaleDto {
  saleId: string;
  kind: 'sale' | 'refund' | 'void';
  training: boolean;
  receiptLabel: string;
  date: string;
  totalMinor: number;
  changeMinor: number;
  voidedBySaleId: string | null;
  lines: SaleLineDto[];
  tenders: { tender: string; amountMinor: number }[];
}

/** "12.50", "12,50" or "12" in francs to Rappen; null when it is not an amount. */
export function parseChf(text: string): number | null {
  const t = text.trim().replace(/'/g, '').replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const [francs, rappen = ''] = t.split('.');
  return Number(francs) * 100 + Number(rappen.padEnd(2, '0'));
}

function parseQty(text: string): number | null {
  const t = text.trim().replace(',', '.');
  if (!/^\d+(\.\d{1,3})?$/.test(t)) return null;
  const n = Number(t);
  return n > 0 ? n : null;
}

const KNOWN_ERRORS = [
  'tenders_short',
  'tenders_exceed_total',
  'module_disabled',
  'empty_sale',
  'needs_buyer_details',
  'gwg_identification_required',
  'void_not_same_day',
  'refund_exceeds_sale',
  'reason_required',
  'pos_currency_unsupported',
  'needs_fx_rate',
  'unit_conversion_inexact',
  'unit_factor_invalid',
] as const;

const saleKey = (s: SaleDto): string => s.saleId;
/** A refund and a void give money back: the list shows them below zero. */
const signedTotal = (s: SaleDto): number => (s.kind === 'sale' ? s.totalMinor : -s.totalMinor);

let nextKey = 1;
const blankLine = (): DraftLine => ({ key: nextKey++, itemId: null, description: '', quantity: '1', price: '', taxCode: '' });

export function Verkauf() {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  // The counter sells in the book's currency (`currency_not_supported` for any other Kasse).
  const currency = useBookCurrency();
  const [lines, setLines] = useState<DraftLine[]>([blankLine()]);
  const [tender, setTender] = useState<Tender>('cash');
  const [given, setGiven] = useState('');
  const [items, setItems] = useState<ItemDto[]>([]);
  const [search, setSearch] = useState('');
  const { busy: selling, send: sendSale, forget } = useOneWrite();
  const { busy: acting, send: sendAct } = useOneWrite();
  const busy = selling || acting;
  // The next customer may buy the same: a changed line, payment or amount given starts a new sale.
  useEffect(() => forget(), [forget, lines, tender, given]);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [sales, setSales] = useState<SaleDto[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [detailText, setDetailText] = useState<string | null>(null);

  // The day's sales take `cash.read`; without it the sale stands alone, no empty list beside it.
  const canRead = useCan(CAP.cashRead);
  const loadDay = useCallback(async () => {
    if (workspaceId === null || !canRead) return;
    const res = await client.call('pos_sales_list', { workspaceId });
    if (!isErr(res.body)) setSales(((res.body as { sales?: SaleDto[] }).sales ?? []) as SaleDto[]);
  }, [client, workspaceId, canRead]);

  useEffect(() => {
    void loadDay();
    if (workspaceId === null) return;
    void client.call('list_items', { workspaceId }).then((res) => {
      if (!isErr(res.body)) setItems((((res.body as { items?: ItemDto[] }).items ?? []) as ItemDto[]).slice(0, 500));
    });
  }, [client, workspaceId, loadDay]);

  const totalMinor = useMemo(() => {
    let sum = 0;
    for (const l of lines) {
      const p = parseChf(l.price);
      const q = parseQty(l.quantity);
      if (p === null || q === null) continue;
      sum += Math.round(p * q);
    }
    return sum;
  }, [lines]);
  const givenMinor = tender === 'cash' ? parseChf(given) : null;
  const changeMinor = givenMinor !== null && givenMinor >= totalMinor ? givenMinor - totalMinor : null;

  const matches = search.trim().length === 0 ? [] : items.filter((i) => i.name.toLowerCase().includes(search.trim().toLowerCase())).slice(0, 8);

  const patch = (key: number, p: Partial<DraftLine>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));
  const addItem = (item: ItemDto) => {
    setLines((ls) => [
      ...ls.filter((l) => l.description !== '' || l.price !== ''),
      { ...blankLine(), itemId: item.id, description: item.name, price: '', taxCode: item.defaultTaxCode ?? '' },
    ]);
    setSearch('');
  };

  const sell = async () => {
    if (workspaceId === null) return;
    setError(null);
    const payload = lines
      .filter((l) => l.description.trim() !== '' || l.itemId !== null)
      .map((l) => {
        const p = parseChf(l.price);
        return {
          ...(l.itemId !== null ? { itemId: l.itemId } : {}),
          ...(l.description.trim() !== '' ? { description: l.description.trim() } : {}),
          quantity: parseQty(l.quantity) ?? 1,
          ...(p !== null ? { unitPriceMinor: p } : {}),
          ...(l.taxCode !== '' ? { taxCode: l.taxCode } : {}),
        };
      });
    const amount = tender === 'cash' ? (givenMinor ?? totalMinor) : totalMinor;
    const res = await sendSale('pos_sale_post', {
      workspaceId,
      lines: payload,
      tenders: [{ tender, amountMinor: amount }],
    });
    if (res === null) return;
    if (isErr(res.body)) {
      setError(res.body.error);
      return;
    }
    setReceipt(((res.body as { receipt?: { text?: string } }).receipt?.text ?? null) as string | null);
    setLines([blankLine()]);
    setGiven('');
    void loadDay();
  };

  const act = async (verb: 'pos_refund_post' | 'pos_sale_void' | 'pos_receipt_reprint', sale: SaleDto) => {
    if (workspaceId === null) return;
    setError(null);
    const input: Record<string, unknown> =
      verb === 'pos_sale_void' ? { workspaceId, saleId: sale.saleId, reason: voidReason.trim() } : { workspaceId, saleId: sale.saleId };
    const res = await sendAct(verb, input);
    if (res === null) return;
    if (isErr(res.body)) {
      setError(res.body.error);
      return;
    }
    setDetailText(((res.body as { receipt?: { text?: string } }).receipt?.text ?? null) as string | null);
    setVoidReason('');
    void loadDay();
  };

  const kindWord = useCallback((s: SaleDto): string => t(`kasseVerkauf.kind.${s.kind}`), [t]);

  // Today's sales on the shared list. A sale is booked in the books' currency only (the engine refuses another Kasse).
  const columns = useMemo<TableColumn<SaleDto>[]>(
    () => [
      {
        key: 'no',
        header: t('kasseVerkauf.col.no'),
        name: true,
        value: (s) => s.receiptLabel,
        render: (s) => (
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            aria-expanded={openId === s.saleId}
            onClick={() => {
              setOpenId(openId === s.saleId ? null : s.saleId);
              setDetailText(null);
            }}
          >
            {s.receiptLabel}
          </button>
        ),
      },
      { key: 'kind', header: t('kasseVerkauf.col.kind'), kind: 'category', value: (s) => `${kindWord(s)}${s.voidedBySaleId !== null ? ` · ${t('kasseVerkauf.voided')}` : ''}` },
      {
        key: 'amount',
        header: t('kasseVerkauf.col.amount'),
        kind: 'amount',
        value: (s) => ({ minor: signedTotal(s), currency }),
        render: (s) => <KasseAmount minor={signedTotal(s)} currency={currency} />,
      },
    ],
    [t, kindWord, openId, currency],
  );
  const list = useTableList<SaleDto>({ id: 'kasse-sales', columns, rows: sales, rowKey: saleKey, loads: 'all' });

  return (
    <section className="kasse-verkauf" aria-label={t('kasseVerkauf.title')}>
      <div className="kasse-verkauf__sale">
        <div className="kasse-verkauf__search">
          <input
            type="search"
            className="input"
            aria-label={t('kasseVerkauf.searchItem')}
            placeholder={t('kasseVerkauf.searchItem')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {matches.length > 0 ? (
            <ul className="kasse-verkauf__matches" role="listbox" aria-label={t('kasseVerkauf.searchItem')}>
              {matches.map((m) => (
                <li key={m.id} role="option" aria-selected={false}>
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => addItem(m)}>
                    {m.name}
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>

        <table className="kasse-verkauf__lines">
          <thead>
            <tr>
              <th scope="col">{t('kasseVerkauf.col.what')}</th>
              <th scope="col">{t('kasseVerkauf.col.qty')}</th>
              <th scope="col">{t('kasseVerkauf.col.price')}</th>
              <th scope="col">{t('kasseVerkauf.col.rate')}</th>
              <th scope="col">
                <span className="visually-hidden">{t('kasseVerkauf.col.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={l.key}>
                <td>
                  <input className="input" aria-label={t('kasseVerkauf.col.what')} value={l.description} onChange={(e) => patch(l.key, { description: e.target.value })} />
                </td>
                <td>
                  <input className="input input--num" inputMode="decimal" aria-label={t('kasseVerkauf.col.qty')} value={l.quantity} onChange={(e) => patch(l.key, { quantity: e.target.value })} />
                </td>
                <td>
                  <input className="input input--num" inputMode="decimal" aria-label={t('kasseVerkauf.col.price')} value={l.price} onChange={(e) => patch(l.key, { price: e.target.value })} />
                </td>
                <td>
                  <Select
                    ariaLabel={t('kasseVerkauf.col.rate')}
                    value={l.taxCode}
                    onChange={(v) => patch(l.key, { taxCode: v })}
                    options={[
                      { value: '', label: t('kasseVerkauf.rate.default') },
                      { value: 'UST81', label: 'UST81' },
                      { value: 'UST26', label: 'UST26' },
                      { value: 'UST38', label: 'UST38' },
                    ]}
                  />
                </td>
                <td>
                  <IconButton
                    icon="remove"
                    small
                    context={t('kasseVerkauf.removeLine', { n: String(i + 1) })}
                    disabled={lines.length === 1}
                    onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <IconButton icon="add" context={t('kasseVerkauf.addLine')} onClick={() => setLines((ls) => [...ls, blankLine()])} />

        <div className="kasse-verkauf__pay">
          <span className="kasse-verkauf__total" aria-live="polite">
            {t('kasseVerkauf.total')} <b>{formatMoney(totalMinor, currency)}</b>
          </span>
          <Select
            ariaLabel={t('kasseVerkauf.tender')}
            value={tender}
            onChange={(v) => setTender(v === 'card' || v === 'twint' ? v : 'cash')}
            options={[
              { value: 'cash', label: t('kasseVerkauf.tenders.cash') },
              { value: 'card', label: t('kasseVerkauf.tenders.card') },
              { value: 'twint', label: t('kasseVerkauf.tenders.twint') },
            ]}
          />
          {tender === 'cash' ? (
            <input className="input input--num" inputMode="decimal" aria-label={t('kasseVerkauf.given')} placeholder={t('kasseVerkauf.given')} value={given} onChange={(e) => setGiven(e.target.value)} />
          ) : null}
          {changeMinor !== null ? (
            <span className="kasse-verkauf__change" data-testid="change">
              {t('kasseVerkauf.change')} <b>{formatMoney(changeMinor, currency)}</b>
            </span>
          ) : null}
          <button type="button" className="btn btn--primary" disabled={busy || lines.every((l) => l.description.trim() === '' && l.itemId === null)} onClick={() => void sell()}>
            {t('kasseVerkauf.sell')}
          </button>
        </div>
        {error !== null ? (
          <p className="kasse-verkauf__error" role="alert">
            {refusalText(t, error, { own: 'kasseVerkauf.error', known: KNOWN_ERRORS as readonly string[], fallback: 'kasseVerkauf.error.generic', fallbackParams: { code: error } })}
          </p>
        ) : null}
        {receipt !== null ? (
          <pre className="kasse-verkauf__receipt" aria-label={t('kasseVerkauf.receipt')}>
            {receipt}
          </pre>
        ) : null}
      </div>

      {canRead && (
        <div className="kasse-verkauf__day">
          {sales.length > 0 && <DataTable<SaleDto> list={list} caption={t('kasseVerkauf.today')} rowClassName={(s) => (openId === s.saleId ? 'is-open' : undefined)} />}
          {list.rows
            .filter((s) => s.saleId === openId)
            .map((s) => (
              <div key={s.saleId} className="kasse-verkauf__detail" role="region" aria-label={`${kindWord(s)} ${s.receiptLabel}`}>
                <ul>
                  {s.lines.map((l) => (
                    <li key={l.lineId}>
                      {l.quantityMilli / 1000} × {l.description} {formatMoney(l.amountMinor, currency)}
                    </li>
                  ))}
                </ul>
                <div className="kasse-verkauf__detailActions">
                  <IconButton icon="copy" name={t('kasseVerkauf.reprint')} context={s.receiptLabel} onClick={() => void act('pos_receipt_reprint', s)} />
                  {s.kind === 'sale' && s.voidedBySaleId === null ? (
                    <>
                      <IconButton
                        icon="restore"
                        name={t('kasseVerkauf.refund')}
                        context={s.receiptLabel}
                        disabled={busy || s.lines.every((l) => l.refundableQuantityMilli <= 0)}
                        onClick={() => void act('pos_refund_post', s)}
                      />
                      <input className="input" aria-label={t('kasseVerkauf.voidReason')} placeholder={t('kasseVerkauf.voidReason')} value={voidReason} onChange={(e) => setVoidReason(e.target.value)} />
                      <IconButton icon="reject" name={t('kasseVerkauf.void')} context={s.receiptLabel} disabled={busy || voidReason.trim() === ''} onClick={() => void act('pos_sale_void', s)} />
                    </>
                  ) : null}
                </div>
                {detailText !== null ? <pre className="kasse-verkauf__receipt">{detailText}</pre> : null}
              </div>
            ))}
        </div>
      )}
    </section>
  );
}

export default Verkauf;
