/**
 * D00 S4a (US-D00.18): the Set group of the Artikel page. A set is one item sold as one line at its own price; this
 * group lists its components (Bestandteile) with their quantities. Adding one goes through the shared item picker,
 * removing one is the `remove` icon, and "Speichern" sends the whole list to `item_components_set`, which runs the
 * MWSTG Art. 19 test and names its refusal (the banner). After a save the info icon names the treatment that
 * carries the set, on hover. Component prices are internal: they are never printed on a document.
 *
 * Low cognitive load (CLAUDE.md, DESIGN.md rule 7): icons with their words on hover, no helper sentences.
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import { isErr, type Err } from '../../lib/client';
import { RECORD } from '../../lib/desk';
import { useBeside, useDesk } from '../../lib/useDesk';
import { useT } from '../../i18n';
import { ErrorBanner, refusalText } from '../../components/states';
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

const WORDS = { keys: { value_changed: 'item.set.changed' } };
type Parts = readonly { itemId: string; quantityMilli: number }[];
const listOf = (components: readonly SetComponentRow[]): Parts => components.map(({ itemId, quantityMilli }) => ({ itemId, quantityMilli }));
const rowsOf = (list: Parts): DraftRow[] => list.map((c) => ({ itemId: c.itemId, quantity: milliToQtyInput(c.quantityMilli) }));

export function SetComponents({ workspaceId, itemId, items, components, canManage, onSaved }: SetComponentsProps) {
  const t = useT();
  const beside = useBeside(useDesk('item', itemId, workspaceId));
  const [rows, setRows] = useState<DraftRow[]>(() => rowsOf(listOf(components)));
  const [query, setQuery] = useState('');
  const [error, setError] = useState<Err | null>(null);
  const [saving, setSaving] = useState(false);
  const [carried, setCarried] = useState<{ predominant: string | null; thresholdPercent: number } | null>(null);
  // Every reload of the page answers a new list. What somebody typed stays, on the list it began with (`from`): saved, that one
  // must still stand, or the engine refuses it and the parts that stand now take its place.
  const stored = JSON.stringify([itemId, listOf(components)]);
  const [from, setFrom] = useState(() => ({ itemId, list: listOf(components) }));
  const typed = JSON.stringify(rows) !== JSON.stringify(rowsOf(from.list));
  const show = (list: Parts) => {
    setFrom({ itemId, list });
    setRows(rowsOf(list));
  };
  useEffect(() => {
    if (!typed || from.itemId !== itemId) show(listOf(components));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored]);

  const nameOf = (id: string) => items.find((i) => i.id === id)?.name ?? id;
  const pickable = useMemo(
    () => items.filter((i) => i.id !== itemId && i.isSet !== true && !rows.some((r) => r.itemId === i.id)),
    [items, itemId, rows],
  );
  const parsed = rows.map((r) => ({ itemId: r.itemId, quantityMilli: parseQtyToMilli(r.quantity) }));
  const valid = parsed.every((r) => r.quantityMilli !== null && r.quantityMilli > 0);
  const dirty = JSON.stringify(parsed) !== JSON.stringify(from.list);
  const newest = useRef(components);
  newest.current = components;

  async function save() {
    if (!valid) return;
    setSaving(true);
    setError(null);
    const list = parsed.map((r) => ({ itemId: r.itemId, quantityMilli: r.quantityMilli as number }));
    let body: unknown = null;
    const end = await beside({
      name: t('item.group.set_components'),
      why: (e) => refusalText(t, e, WORDS),
      order: RECORD,
      act: async ({ send }) => {
        body = await send('item_components_set', { itemId, components: list, expected: from.list });
        return isErr(body as Err) ? { refused: body as Err } : { done: null };
      },
    });
    setSaving(false);
    if ('refused' in end) {
      setError(end.refused);
      if (end.refused.error === 'value_changed') show(listOf(newest.current));
      return;
    }
    // What was typed while it was saved stays, now on the saved list.
    setFrom({ itemId, list });
    const check = (body as unknown as { check: { ok: boolean; basis?: { predominant: string | null; thresholdPercent: number } } | null }).check;
    setCarried(check !== null && check.ok && check.basis !== undefined ? { predominant: check.basis.predominant, thresholdPercent: check.basis.thresholdPercent } : null);
    onSaved(list);
  }

  return (
    <div className="item-set" data-testid="item-set">
      {error !== null && <ErrorBanner error={error} {...(error.error === 'value_changed' ? { message: refusalText(t, error, WORDS) } : {})} />}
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
