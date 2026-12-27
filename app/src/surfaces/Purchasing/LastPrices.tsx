/**
 * D352 (D02 §7f, US-D02.86): what this item cost the last times, one press beside the price field. The engine decides
 * which prices count (`po_last_prices`). Nothing is read before the press. The owner's pick «The row is the button»
 * (24.12.2026): a row in the order's currency puts its price into the line and closes the card; one in another currency is
 * there to read, nothing is converted. Without `onTake` (`purchasing.last_price_take` = `read`) every row is there to read.
 */
import { useEffect, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { formatDate, useT } from '../../i18n';
import { formatQtyMilli, formatUnitPriceMicro } from '../../lib/decimalInput';
import { ErrorBanner, refusalText } from '../../components/states';
import { FloatingCard } from '../../components/FloatingCard';
import { IconButton } from '../../components/IconButton';

interface LastPrice {
  poId: string;
  number: string | null;
  day: string;
  supplierName: string | null;
  currency: string;
  mainQtyMilli: number;
  unitPriceMicro: number;
}

interface Answer {
  here: LastPrice[];
  elsewhere: LastPrice[];
}

export interface LastPricesProps {
  workspaceId: string | null;
  itemId: string;
  supplierId: string;
  /** The unit the line is saved with (`unitOfLine`): its price is per this many main units, one when it says none. */
  unit: LineUnit;
  /** The word of the item's own unit, for a line that counts in it; empty when the item has none. */
  mainUnit: string;
  /** The currency of the order: only a price in it can be taken. */
  currency?: string;
  /** Takes the price of a row, in millionths per the unit of the line. */
  onTake?: (unitPriceMicro: number) => void;
}

export interface LineUnit {
  purchaseUnit?: string;
  purchaseFactor?: number;
}

export function LastPrices({ workspaceId, itemId, supplierId, unit, mainUnit, currency, onTake }: LastPricesProps) {
  const t = useT();
  const client = useClient();
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const root = useRef<HTMLSpanElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const factor = unit.purchaseFactor ?? 1;

  useEffect(() => {
    if (!open || workspaceId === null) return undefined;
    let live = true;
    setAnswer(null);
    setError(null);
    void client.call('po_last_prices', { workspaceId, itemId, purchaseFactor: factor, ...(supplierId === '' ? {} : { supplierContactId: supplierId }) }).then(({ body }) => {
      if (!live) return;
      if (isErr(body)) setError(body);
      else setAnswer(body as unknown as Answer);
    });
    return () => {
      live = false;
    };
  }, [open, client, workspaceId, itemId, supplierId, factor]);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (root.current?.contains(target) !== true && card.current?.contains(target) !== true) setOpen(false);
    };
    card.current?.focus();
    // On the window, so before the drawer the card stands over: Escape, or Tab past the last row (Shift and Tab before the
    // first), closes the card alone, back to its button.
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Tab') {
        if (card.current?.contains(event.target as Node) !== true) return;
        const rows = [...card.current.querySelectorAll('button')];
        const next = rows.indexOf(event.target as HTMLButtonElement) + (event.shiftKey ? -1 : 1);
        if (rows[next] !== undefined) {
          event.preventDefault();
          event.stopImmediatePropagation();
          rows[next].focus();
          return;
        }
      } else if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setOpen(false);
      root.current?.querySelector('button')?.focus();
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const per = factor === 1 ? mainUnit : unit.purchaseUnit ?? String(factor);
  const title = per === '' ? t('po.lastPrices.title') : t('po.lastPrices.titlePer', { unit: per });
  const group = (heading: string, rows: readonly LastPrice[], who: (r: LastPrice) => string) =>
    rows.length === 0 ? null : (
      <section aria-label={heading}>
        <h4>{heading}</h4>
        <ul>
          {rows.map((r, i) => {
            const price = `${r.currency} ${formatUnitPriceMicro(r.unitPriceMicro)}`;
            const foreign = onTake !== undefined && r.currency !== currency;
            const cells = (
              <>
                <span className="t-num">{formatDate(r.day)}</span>
                <span className="po-last__who">
                  {who(r)}
                  {foreign && <span className="po-lines__sub">{t('po.lastPrices.otherCurrency')}</span>}
                </span>
                <span className="t-num po-last__qty">{t('po.lastPrices.qty', { qty: formatQtyMilli(Math.round(r.mainQtyMilli / factor)) })}</span>
                <span className="t-num po-last__price">{price}</span>
              </>
            );
            return (
              <li key={`${r.poId}-${i}`}>
                {onTake === undefined || foreign ? (
                  <div className={foreign ? 'po-last__row po-last__row--read' : 'po-last__row'}>{cells}</div>
                ) : (
                  <button
                    type="button"
                    className="po-last__row po-last__row--take"
                    aria-label={t('po.lastPrices.takeRow', { price, day: formatDate(r.day), who: who(r) })}
                    onClick={() => {
                      onTake(r.unitPriceMicro);
                      setOpen(false);
                      root.current?.querySelector('button')?.focus();
                    }}
                  >
                    {cells}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </section>
    );

  return (
    <span ref={root} className="po-last">
      <IconButton icon="trend" small name={t('po.lastPrices.title')} context={t('po.field.price')} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((v) => !v)} />
      <FloatingCard open={open} anchorRef={root} cardRef={card} align="start" onDismiss={() => setOpen(false)} dialog tabIndex={-1} aria-label={title} className="po-last__card">
        <h3>{title}</h3>
        {error !== null && <ErrorBanner message={refusalText(t, error)} />}
        {answer !== null && (
          <>
            {group(t('po.lastPrices.here'), answer.here, (r) => r.number ?? '')}
            {group(t(supplierId === '' ? 'po.lastPrices.everyone' : 'po.lastPrices.elsewhere'), answer.elsewhere, (r) => r.supplierName ?? '')}
            {answer.here.length + answer.elsewhere.length === 0 && <p>{t('po.lastPrices.none')}</p>}
          </>
        )}
      </FloatingCard>
    </span>
  );
}
