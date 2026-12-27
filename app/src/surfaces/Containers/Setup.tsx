/** The tab «Gebinde»: which items are containers, what travels in each, and the VAT code of a kept deposit. */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { DataTable } from '../../components/DataTable';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Select } from '../../components/Select';
import { useTableList, type TableColumn } from '../../components/TableList';
import { Tooltip } from '../../components/Tooltip';
import { VOCABULARY } from '../../components/icons';
import { LockGlyph } from '../../components/states/glyphs';
import { useT } from '../../i18n';
import { plainNumber } from '../../lib/plainNumber';
import { Stop, type TaxOption } from './Slip';
import { amount, countOf, digits, pieces, type Container, type Size } from './containers';

export interface ItemOption {
  id: string;
  name: string;
  unit: string | null;
  priceMinor: number;
  currency: string;
  /** Its sales VAT code, null when it has none. */
  taxCode: string | null;
}

/** The change of one container: what `container_set` takes. `undo` puts back what stood before. */
export type SetContainer = (c: Container, change: { holds?: { itemId: string; qty: number }[]; keptTaxCode?: string | null }, said?: string) => Promise<boolean>;

const insideOf = (containers: readonly Container[], outer: string, wanted: string): boolean => {
  const c = containers.find((x) => x.itemId === outer);
  return c !== undefined && c.holds.some((h) => h.itemId === wanted || insideOf(containers, h.itemId, wanted));
};

function HoldQty({ name, qty, locked, onSet }: { name: string; qty: number; locked: boolean; onSet: (qty: number) => void }) {
  const t = useT();
  const [typed, setTyped] = useState(String(qty));
  useEffect(() => setTyped(String(qty)), [qty]);
  const wrong = countOf(typed) <= 0;
  const leave = () => {
    if (wrong) setTyped(String(qty));
    else if (countOf(typed) !== qty) onSet(countOf(typed));
  };
  return (
    <input
      className="field t-num containers__count"
      inputMode="numeric"
      autoComplete="off"
      aria-label={t('containers.setup.qty', { name })}
      aria-invalid={wrong || undefined}
      readOnly={locked}
      value={typed}
      onChange={(e) => setTyped(digits(e.target.value))}
      onBlur={leave}
      onKeyDown={(e) => {
        if (e.key === 'Enter') leave();
      }}
    />
  );
}

/** A plus that opens the list of items under it (the shared `Select` behind a plus, as on «Wiederholungen»). */
export function PlusSelect({ label, options, locked, onPick, className = '' }: { label: string; options: readonly { value: string; label: string; hint?: string }[]; locked: boolean; onPick: (id: string) => void; className?: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (locked) {
    return (
      <Tooltip content={t('containers.noRight', { right: t('containers.right.masterData') })}>
        <button type="button" className="btn btn--ghost btn--icon btn--sm" aria-disabled="true">
          <LockGlyph size={16} />
          <span className="visually-hidden">{label}</span>
        </button>
      </Tooltip>
    );
  }
  return (
    <Tooltip content={label} suppressed={open}>
      <Select className={`containers__plus ${className}`} ariaLabel={label} value="" leading={<VOCABULARY.add.glyph size={16} />} popMinWidth={280} onOpenChange={setOpen} options={options} onChange={onPick} />
    </Tooltip>
  );
}

export function Setup({ containers, items, keep, size, taxes, canWrite, open, onOpen, onSet, onEnd, stillOut, onShow, onClearSearch }: {
  containers: readonly Container[];
  items: readonly ItemOption[];
  keep: (c: Container) => boolean;
  size: Size;
  taxes: readonly TaxOption[];
  canWrite: boolean;
  open: string | null;
  onOpen: (itemId: string | null) => void;
  onSet: SetContainer;
  onEnd: (c: Container) => void;
  /** The container that could not be ended, with how many are still with customers. */
  stillOut: { itemId: string; n: number } | null;
  onShow: (c: Container) => void;
  onClearSearch: () => void;
}) {
  const t = useT();
  const cur = t('containers.cur');
  const names = useMemo(() => containers.map((c) => c.name), [containers]);
  const holdWords = useCallback(
    (c: Container): ReactNode =>
      c.holds.length === 0
        ? t('containers.setup.empty')
        : c.holds.map((h, i) => (
            <Fragment key={h.itemId}>
              {i > 0 && ` ${t('containers.setup.or')} `}
              <span className="containers__whole">{names.includes(h.name) ? pieces(plainNumber(h.qty), h.qty === 1, h.name, names) : `${plainNumber(h.qty)} ${h.name}`}</span>
            </Fragment>
          )),
    [t, names],
  );
  const columns = useMemo<TableColumn<Container>[]>(() => {
    const deposit: TableColumn<Container> = { key: 'deposit', header: t('containers.col.deposit', { cur }), sortOnly: true, align: 'end', width: size === 'wide' ? 150 : 134, value: (c) => c.depositMinor, render: (c) => <span className="t-num">{size === 'phone' ? `${cur} ${amount(c.depositMinor)}` : amount(c.depositMinor)}</span> };
    const name: TableColumn<Container> = {
      key: 'name',
      header: t('containers.col.container'),
      name: true,
      sortOnly: true,
      value: (c) => c.name,
      ...(size === 'phone'
        ? {
            render: (c: Container) => (
              <span className="containers__name">
                {c.name}
                <small>{holdWords(c)}</small>
              </span>
            ),
          }
        : {}),
    };
    if (size === 'phone') return [name, deposit];
    return [name, { key: 'holds', header: t('containers.col.inside'), sortOnly: true, width: size === 'wide' ? 556 : 216, value: (c) => c.holds.length, render: (c) => <span className="containers__wrapWords">{holdWords(c)}</span> }, deposit];
  }, [t, cur, size, holdWords]);
  const list = useTableList<Container>({ id: `containers.setup.${size}`, columns, rows: containers, rowKey: (c) => c.itemId, loads: 'all', keep });

  const body = (c: Container) => {
    const free = items.filter((i) => i.id !== c.itemId && !c.holds.some((h) => h.itemId === i.id) && !insideOf(containers, i.id, c.itemId));
    const holds = c.holds.map((h) => ({ itemId: h.itemId, qty: h.qty }));
    const tax = taxes.find((x) => x.code === c.keptTaxCode);
    return (
      <div className="containers__op">
        <ul className="containers__holds">
          {c.holds.map((h) => (
            <li key={h.itemId}>
              <span>{h.name}</span>
              <span className="containers__qf">
                <HoldQty name={h.name} qty={h.qty} locked={!canWrite} onSet={(qty) => void onSet(c, { holds: holds.map((x) => (x.itemId === h.itemId ? { ...x, qty } : x)) })} />
                <span>{items.find((i) => i.id === h.itemId)?.unit ?? t('containers.setup.piece')}</span>
              </span>
              {canWrite && <IconButton icon="close" small name={t('containers.setup.remove', { name: h.name })} context={t('containers.setup.removeShort')} onClick={() => void onSet(c, { holds: holds.filter((x) => x.itemId !== h.itemId) }, t('containers.setup.said.removed', { name: h.name }))} />}
            </li>
          ))}
        </ul>
        <PlusSelect label={t('containers.setup.addItem')} locked={!canWrite} options={free.map((i) => ({ value: i.id, label: i.name }))} onPick={(itemId) => void onSet(c, { holds: [...holds, { itemId, qty: 1 }] })} />
        {stillOut !== null && stillOut.itemId === c.itemId && (
          <div className="containers__warns">
            <Stop onPress={() => onShow(c)}>{t(stillOut.n === 1 ? 'containers.setup.stillOut1' : 'containers.setup.stillOut', { n: plainNumber(stillOut.n) })}</Stop>
          </div>
        )}
        <div className="containers__setupFoot">
          <span className="containers__lab">{t('containers.setup.keptTax')}</span>
          {canWrite ? (
            <Select value={c.keptTaxCode ?? ''} options={taxes.map((x) => ({ value: x.code, label: x.label }))} {...(tax === undefined ? {} : { displayLabel: tax.short })} placeholder={t('containers.slip.taxChoose')} ariaLabel={t('containers.setup.keptTax')} onChange={(code) => void onSet(c, { keptTaxCode: code })} />
          ) : (
            <span>{tax?.short ?? t('containers.slip.taxMissing')}</span>
          )}
          <span className="containers__gap" />
          {canWrite && <OverflowMenu label={t('containers.setup.more', { name: c.name })} items={[{ key: 'end', label: t('containers.setup.end'), onSelect: () => onEnd(c) }]} />}
        </div>
      </div>
    );
  };
  // The field of an item just added takes the cursor.
  const root = useRef<HTMLDivElement | null>(null);
  const openHolds = containers.find((c) => c.itemId === open)?.holds.length ?? 0;
  const before = useRef({ open, openHolds });
  useEffect(() => {
    if (before.current.open === open && openHolds > before.current.openHolds) {
      const fields = root.current?.querySelectorAll<HTMLInputElement>('.containers__holds input');
      fields?.[fields.length - 1]?.focus();
    }
    before.current = { open, openHolds };
  }, [open, openHolds]);

  return (
    <div ref={root}>
      <DataTable
        plain
        list={list}
        caption={t('containers.tab.containers')}
        noMatch={
          <div className="containers__none">
            {t('containers.none.title')}
            <button type="button" className="btn btn--ghost" onClick={() => { list.view.clearAll(); onClearSearch(); }}>
              {t('containers.none.close')}
            </button>
          </div>
        }
        expand={{ label: (c) => t('containers.open', { name: c.name }), openKey: open, onOpenChange: onOpen, render: body }}
      />
    </div>
  );
}
