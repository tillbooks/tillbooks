/**
 * The Lager page's movement dialog (D01, the human face of `stock_move`): «Bewegung» from the page head or an open
 * item row, «Korrigieren» from the row (it opens on Korrektur). Receipt, issue, correction and return; a transfer
 * asks for two locations and lives in the Umlagern dialog (`inventory_transfer`, lg-tr-d01).
 *
 * THE PADLOCK (A24): the dialog is reachable only with `manage_master_data`; the engine's own gate decides. Swiss
 * input (lg-mv-input): whole units ("1,5" is refused, never booked as 1), cost as "12,50".
 *
 * The page that was here (the D01 on-hand grid with its D01 valuation and stocktake panels) became the Lager page
 * (`Lager.tsx`, the owner's layout pick of 25.11.2026): its valuation is J06's run, its count J05's.
 */
import { useState, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { ErrorBanner, refusalText } from '../../components/states';
import type { Err } from '../../lib/client';
import { parseFrancsToMinor, parseStockQty } from '../../lib/stockInput';

export interface LocationOpt {
  id: string;
  name: string;
}
export interface ItemOpt {
  id: string;
  name: string;
}

// lg-tr-d01: no `transfer` here. This dialog has no destination field, so a transfer it offered always
// failed; transfers live in the Umlagern dialog (inventory_transfer), which asks for both locations.
const REASONS = ['receipt', 'issue', 'adjust', 'return'] as const;
export type Reason = (typeof REASONS)[number];

/** The field of a stock form a refusal is about, by its code; the forms name their own locations and record ids. */
const REFUSAL_FIELD: Readonly<Record<string, string>> = {
  invalid_qty: 'qty',
  positive_qty: 'qty',
  insufficient_stock: 'qty',
  invalid_cost: 'cost',
  missing_cost: 'cost',
};

/**
 * A stock form's refusal, in the form: `at(field)` is the sentence under the field it is about, `banner` the
 * refusal that is about none. `where` maps the forms' own ids (`{ [locationId]: 'from' }`) and the engine's input
 * names (`{ toLocationId: 'to' }`) to their fields.
 */
export function useFormRefusal(where: Readonly<Record<string, string>>): {
  at: (field: string) => string | undefined;
  banner: ReactNode;
  set: (error: Err | string | null) => void;
} {
  const t = useT();
  const [refusal, set] = useState<Err | string | null>(null);
  if (refusal === null) return { at: () => undefined, banner: null, set };
  const error: Err = typeof refusal === 'string' ? { ok: false, error: refusal } : refusal;
  const named = [error.locationId, error.field].find((v): v is string => typeof v === 'string' && v in where);
  const field = REFUSAL_FIELD[error.error] ?? (named === undefined ? undefined : where[named]);
  // How many there are, when the engine says it: the number to type is then in the sentence.
  const available = error.error === 'insufficient_stock' && typeof error.available === 'number' && error.available > 0 ? error.available : null;
  const text = refusalText(t, error, {
    own: 'stock.error',
    ...(available === null ? {} : { keys: { insufficient_stock: 'stock.error.only_available' }, params: { n: String(available) } }),
  });
  return {
    at: (f) => (f === field ? text : undefined),
    banner: field === undefined ? <ErrorBanner error={error} message={text} /> : null,
    set,
  };
}

function idemKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function MovementDialog({
  items,
  locations,
  placeOf,
  initialItemId,
  initialReason = 'receipt',
  onClose,
  onSaved,
}: {
  items: ItemOpt[];
  /** Every place that can be chosen for an item. */
  locations: (itemId: string) => LocationOpt[];
  /** The place an item lies in, the one the dialog starts on; it follows the item until a place is picked. */
  placeOf: (itemId: string) => string;
  /** The item the dialog opens on (the open row's), else the first. */
  initialItemId?: string;
  /** «Bewegung» opens on Zugang, «Korrigieren» on Korrektur. */
  initialReason?: Reason;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [itemId, setItemId] = useState(initialItemId ?? items[0]?.id ?? '');
  const [picked, setPicked] = useState<string | null>(null);
  const locationId = picked ?? placeOf(itemId);
  const [qty, setQty] = useState('');
  const [reason, setReason] = useState<Reason>(initialReason);
  const [unitCost, setUnitCost] = useState('');
  const [saving, setSaving] = useState(false);
  const refusal = useFormRefusal({ [locationId]: 'location', locationId: 'location', itemId: 'item', unitCostMinor: 'cost', qty: 'qty' });

  const save = async () => {
    if (workspaceId === null) return;
    refusal.set(null);
    // lg-mv-input: whole units ("1,5" is refused, never booked as 1), Swiss cost input ("12,50").
    const qtyNum = parseStockQty(qty, { signed: true });
    if (qtyNum === null || qtyNum === 0) {
      refusal.set('invalid_qty');
      return;
    }
    const costMinor = unitCost.trim() === '' ? null : parseFrancsToMinor(unitCost);
    if (unitCost.trim() !== '' && costMinor === null) {
      refusal.set('invalid_cost');
      return;
    }
    setSaving(true);
    const input: Record<string, unknown> = { workspaceId, itemId, locationId, qty: qtyNum, reason, idempotencyKey: idemKey('mv') };
    if (costMinor !== null) input.unitCostMinor = costMinor;
    const resp = await client.call('stock_move', input);
    setSaving(false);
    if (isErr(resp.body)) {
      refusal.set(resp.body);
      return;
    }
    await onSaved();
  };

  return (
    <DetailDrawer
      open
      onClose={onClose}
      title={t('stock.action.record_movement')}
      closeLabel={t('stock.toast.dismiss')}
      footer={
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => void save()}
          disabled={saving || locationId === '' || itemId === ''}
        >
          {t('stock.dialog.save')}
        </button>
      }
    >
      <div className="form-stack stock-form">
        {refusal.banner}
        <Field label={t('stock.movement.item')} size="name" error={refusal.at('item')}>
          <Select
            value={itemId}
            onChange={(value) => {
              setItemId(value);
              setPicked(null);
            }}
            options={items.map((i) => ({ value: i.id, label: i.name }))}
            ariaLabel={t('stock.movement.item')}
          />
        </Field>
        <div className="form-line">
          <Field label={t('stock.movement.location')} size="name" error={refusal.at('location')}>
            <Select
              value={locationId}
              onChange={setPicked}
              options={locations(itemId).map((l) => ({ value: l.id, label: l.name }))}
              ariaLabel={t('stock.movement.location')}
            />
          </Field>
          <Field label={t('stock.movement.reason_label')} size="short">
            <Select
              value={reason}
              onChange={(value) => setReason(value as Reason)}
              options={REASONS.map((r) => ({ value: r, label: t(`stock.reason.${r}`) }))}
              ariaLabel={t('stock.movement.reason_label')}
            />
          </Field>
        </div>
        <div className="form-line">
          <Field label={t('stock.movement.qty')} size="code" error={refusal.at('qty')}>
            <input className="field" inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} />
          </Field>
          <Field label={t('stock.movement.unit_cost')} size="amount" error={refusal.at('cost')}>
            <input className="field" inputMode="decimal" value={unitCost} onChange={(e) => setUnitCost(e.target.value)} />
          </Field>
        </div>
      </div>
    </DetailDrawer>
  );
}
