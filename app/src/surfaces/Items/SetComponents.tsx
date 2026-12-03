/**
 * D00 S4a (US-D00.18): the Set group of the Artikel page. A set is one item sold as one line at its own price; this
 * group lists its components (Bestandteile) with their quantities. Adding one goes through the shared item picker,
 * removing one is the `remove` icon, and "Speichern" sends the whole list to `item_components_set`, which runs the
 * MWSTG Art. 19 test and names its refusal (the banner). After a save the info icon names the treatment that
 * carries the set, on hover. Component prices are internal: they are never printed on a document.
 *
 * Low cognitive load (CLAUDE.md, DESIGN.md rule 7): icons with their words on hover, no helper sentences.
 */
import { useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useT } from '../../i18n';
import { ErrorBanner } from '../../components/states';
import { IconButton } from '../../components/IconButton';
import { ItemPicker, type PickerItem } from '../Documents/ItemPicker';
import { milliToQtyInput, parseQtyToMilli } from './model';

export interface SetComponentRow {
  itemId: string;
  quantityMilli: number;
}

interface DraftRow {
  itemId: string;
  quantity: string;
}

/** The shares of a passed check, for the hover text: "8.1 %: 70 %". Treatment keys are `output:<bp>`, `zero`, `exempt`. */
export function treatmentLabel(key: string, words: { zero: string; exempt: string }): string {
  if (key.startsWith('output:')) {
    const bp = Number(key.slice('output:'.length));
    return `${(bp / 100).toFixed(1)} %`;
  }
  return key === 'zero' ? words.zero : key === 'exempt' ? words.exempt : key;
}

export interface SetComponentsProps {
  workspaceId: string;
  itemId: string;
  /** The catalog the picker offers (the item itself and other sets are left out). */
  items: readonly (PickerItem & { isSet?: boolean })[];
  /** The stored list, as `get_item` answered it. */
  components: readonly SetComponentRow[];
  canManage: boolean;
  /** Called after a save, so the page reloads the record. */
  onSaved: (components: SetComponentRow[]) => void;
}

export function SetComponents({ workspaceId, itemId, items, components, canManage, onSaved }: SetComponentsProps) {
  const t = useT();
  const client = useClient();
  const [rows, setRows] = useState<DraftRow[]>(() => components.map((c) => ({ itemId: c.itemId, quantity: milliToQtyInput(c.quantityMilli) })));
  const [query, setQuery] = useState('');
  const [error, setError] = useState<Err | null>(null);
  const [saving, setSaving] = useState(false);
  const [carried, setCarried] = useState<{ predominant: string | null; thresholdPercent: number } | null>(null);
  useEffect(() => {
    setRows(components.map((c) => ({ itemId: c.itemId, quantity: milliToQtyInput(c.quantityMilli) })));
  }, [components]);

  const nameOf = (id: string) => items.find((i) => i.id === id)?.name ?? id;
  const pickable = useMemo(
    () => items.filter((i) => i.id !== itemId && i.isSet !== true && !rows.some((r) => r.itemId === i.id)),
    [items, itemId, rows],
  );
  const parsed = rows.map((r) => ({ itemId: r.itemId, quantityMilli: parseQtyToMilli(r.quantity) }));
  const valid = parsed.every((r) => r.quantityMilli !== null && r.quantityMilli > 0);
  const dirty =
    parsed.length !== components.length || parsed.some((r, i) => r.itemId !== components[i]?.itemId || r.quantityMilli !== components[i]?.quantityMilli);

  async function save() {
    if (!valid) return;
    setSaving(true);
    setError(null);
    const list = parsed.map((r) => ({ itemId: r.itemId, quantityMilli: r.quantityMilli as number }));
    const { body } = await client.call('item_components_set', { workspaceId, itemId, components: list });
    setSaving(false);
    if (isErr(body)) {
      setError(body);
      return;
    }
    const check = (body as unknown as { check: { ok: boolean; basis?: { predominant: string | null; thresholdPercent: number } } | null }).check;
    setCarried(check !== null && check.ok && check.basis !== undefined ? { predominant: check.basis.predominant, thresholdPercent: check.basis.thresholdPercent } : null);
    onSaved(list);
  }

  return (
    <div className="item-set" data-testid="item-set">
      {error !== null && <ErrorBanner error={error} />}
      <ul className="item-set__rows">
        {rows.map((r, index) => (
          <li key={r.itemId} className="item-set__row">
            <span className="item-set__name">{nameOf(r.itemId)}</span>
            <input
              className="field item-set__qty"
              inputMode="decimal"
              aria-label={t('item.set.quantity', { name: nameOf(r.itemId) })}
              value={r.quantity}
              disabled={!canManage}
              aria-invalid={parseQtyToMilli(r.quantity) === null || parseQtyToMilli(r.quantity) === 0}
              onChange={(e) => setRows(rows.map((x, i) => (i === index ? { ...x, quantity: e.target.value } : x)))}
            />
            {canManage && (
              <IconButton
                icon="remove"
                small
                name={t('item.set.remove', { name: nameOf(r.itemId) })}
                context={t('item.set.removeContext')}
                onClick={() => setRows(rows.filter((_, i) => i !== index))}
              />
            )}
          </li>
        ))}
      </ul>
      {canManage && (
        <div className="item-set__add">
          <ItemPicker
            value={query}
            onChange={setQuery}
            items={pickable}
            ariaLabel={t('item.set.add')}
            placeholder={t('item.set.add')}
            onPick={(picked) => {
              setRows([...rows, { itemId: picked.id, quantity: '1' }]);
              setQuery('');
            }}
          />
          <button type="button" className="btn btn--secondary btn--sm" disabled={!dirty || !valid || saving} onClick={() => void save()}>
            {t('item.set.save')}
          </button>
          {carried !== null && carried.predominant !== null && (
            <IconButton
              icon="info"
              small
              name={t('item.set.carried')}
              context={t('item.set.carriedContext', {
                treatment: treatmentLabel(carried.predominant, { zero: t('item.set.zero'), exempt: t('item.set.exempt') }),
                threshold: String(carried.thresholdPercent),
              })}
            />
          )}
        </div>
      )}
    </div>
  );
}
