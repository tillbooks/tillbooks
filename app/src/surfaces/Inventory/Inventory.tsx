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
import { useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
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

function idemKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function MovementDialog({
  items,
  locations,
  initialItemId,
  initialReason = 'receipt',
  onClose,
  onSaved,
  onError,
}: {
  items: ItemOpt[];
  locations: LocationOpt[];
  /** The item the dialog opens on (the open row's), else the first. */
  initialItemId?: string;
  /** «Bewegung» opens on Zugang, «Korrigieren» on Korrektur. */
  initialReason?: Reason;
  onClose: () => void;
  onSaved: () => Promise<void>;
  /** A refusal (the whole `Err`, so its flags reach the toast's sentence) or a local check's code. */
  onError: (error: Err | string) => void;
}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [itemId, setItemId] = useState(initialItemId ?? items[0]?.id ?? '');
  const [locationId, setLocationId] = useState(locations[0]?.id ?? '');
  const [qty, setQty] = useState('');
  const [reason, setReason] = useState<Reason>(initialReason);
  const [unitCost, setUnitCost] = useState('');
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (workspaceId === null) return;
    // lg-mv-input: whole units ("1,5" is refused, never booked as 1), Swiss cost input ("12,50").
    const qtyNum = parseStockQty(qty, { signed: true });
    if (qtyNum === null || qtyNum === 0) {
      onError('invalid_qty');
      return;
    }
    const costMinor = unitCost.trim() === '' ? null : parseFrancsToMinor(unitCost);
    if (unitCost.trim() !== '' && costMinor === null) {
      onError('invalid_input');
      return;
    }
    setSaving(true);
    const input: Record<string, unknown> = { workspaceId, itemId, locationId, qty: qtyNum, reason, idempotencyKey: idemKey('mv') };
    if (costMinor !== null) input.unitCostMinor = costMinor;
    const resp = await client.call('stock_move', input);
    setSaving(false);
    if (isErr(resp.body)) {
      onError(resp.body);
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
      <div className="form-stack">
        <Field label={t('stock.movement.item')} size="name">
          <Select
            value={itemId}
            onChange={(value) => setItemId(value)}
            options={items.map((i) => ({ value: i.id, label: i.name }))}
            ariaLabel={t('stock.movement.item')}
          />
        </Field>
        <div className="form-line">
          <Field label={t('stock.movement.location')} size="short">
            <Select
              value={locationId}
              onChange={(value) => setLocationId(value)}
              options={locations.map((l) => ({ value: l.id, label: l.name }))}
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
          <Field label={t('stock.movement.qty')} size="code">
            <input className="field" inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} />
          </Field>
          <Field label={t('stock.movement.unit_cost')} size="amount">
            <input className="field" inputMode="decimal" value={unitCost} onChange={(e) => setUnitCost(e.target.value)} />
          </Field>
        </div>
      </div>
    </DetailDrawer>
  );
}
