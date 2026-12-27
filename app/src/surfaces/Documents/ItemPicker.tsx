/**
 * D00 S1 (US-D00.7): THE SHARED ITEM PICKER on a sales line's description field (the invoice and the quote
 * editor). Typing searches the catalog by name and Artikelnummer; choosing an item hands it to the editor,
 * which fills the line ONCE through the engine (`fillFromItem: true`): the picker itself prices nothing, so
 * the price, the VAT code and the text a line shows are always the engine's (one filler, guarded by
 * `test/sales/line-fill-single-filler.test.mjs`).
 *
 * The list opens BELOW the field and never covers it (DESIGN.md, rule 7). Archived items are not in
 * `list_items`; a draft or unsold item (US-D00.10/.14) is not offered once the record carries the flag. On an
 * empty catalog the list offers "Artikel anlegen" in place. Keyboard: arrows move, Enter picks, Escape closes.
 */
import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { Overlay } from '../../components/Overlay';
import { UNPLACED, useAnchoredPlacement } from '../../lib/useAnchoredPlacement';
import { useKeepInView } from '../../lib/useKeepInView';

import { useT } from '../../i18n';
// The overlay treatment of the shared Combobox (one hairline, one shadow, the listbox tier): design tokens only.
import '../../components/AccountCombobox.css';

/** What the picker needs of an item (`list_items` sends more). */
export interface PickerItem {
  id: string;
  name: string;
  sku?: string | null;
  defaultTaxCode?: string | null;
  archived?: boolean;
  /** US-D00.10, when the record carries it. */
  status?: string | null;
  /** US-D00.14, when the record carries it. */
  isSold?: boolean | null;
  /** D00 G1 r6 F2: the stock unit (`list_items` answers it), sent back as the line's unit triple at 1/1. */
  unit?: string | null;
}

/** The items a sales line may pick: not archived, not a draft, sold. */
export function pickableItems(items: readonly PickerItem[]): PickerItem[] {
  return items.filter((i) => i.archived !== true && i.status !== 'draft' && i.isSold !== false);
}

/** Name or Artikelnummer contains the query, case-insensitive; an empty query matches nothing. */
export function matchItems(items: readonly PickerItem[], query: string, limit = 8): PickerItem[] {
  const q = query.trim().toLowerCase();
  if (q === '') return [];
  return items.filter((i) => i.name.toLowerCase().includes(q) || (i.sku ?? '').toLowerCase().includes(q)).slice(0, limit);
}

export interface ItemPickerProps {
  value: string;
  onChange: (text: string) => void;
  onPick: (item: PickerItem) => void;
  /** The catalog, or null while unknown (then the field is a plain text field). */
  items: readonly PickerItem[] | null;
  /** Opens the item form in place; offered on an empty catalog only. */
  onCreate?: () => void;
  ariaLabel: string;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
}

export function ItemPicker({ value, onChange, onPick, items, onCreate, ariaLabel, placeholder, className, disabled }: ItemPickerProps) {
  const t = useT();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const pickable = useMemo(() => (items === null ? null : pickableItems(items)), [items]);
  const matches = useMemo(() => (pickable === null ? [] : matchItems(pickable, value)), [pickable, value]);
  const offerCreate = pickable !== null && pickable.length === 0 && onCreate !== undefined;
  const optionCount = offerCreate ? 1 : matches.length;
  const shown = open && optionCount > 0;
  const listRef = useRef<HTMLUListElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  // The list is in the overlay layer (a portal on body), fixed under the field, so no container clips it.
  const place = useAnchoredPlacement(shown, { anchorRef: rootRef, floatingRef: listRef, estimate: 280, align: 'start', follow: true, matchWidth: true, onDismiss: () => undefined });
  useKeepInView(listRef, shown && place !== null, rootRef);

  function choose(index: number) {
    if (offerCreate) {
      setOpen(false);
      onCreate?.();
      return;
    }
    const item = matches[index];
    if (item === undefined) return;
    setOpen(false);
    onPick(item);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (!shown) {
      if (e.key === 'ArrowDown' && optionCount > 0) {
        setOpen(true);
        setActive(0);
        e.preventDefault();
      }
      return;
    }
    if (e.key === 'ArrowDown') {
      setActive((a) => Math.min(a + 1, optionCount - 1));
      e.preventDefault();
    } else if (e.key === 'ArrowUp') {
      setActive((a) => Math.max(a - 1, 0));
      e.preventDefault();
    } else if (e.key === 'Enter') {
      choose(active);
      e.preventDefault();
    } else if (e.key === 'Escape') {
      setOpen(false);
      e.preventDefault();
    }
  }

  return (
    <div className="combobox" ref={rootRef}>
      <input
        type="text"
        className={`combobox__input ${className ?? 'field'}`}
        role="combobox"
        aria-label={ariaLabel}
        aria-autocomplete="list"
        aria-expanded={shown}
        aria-controls={shown ? listId : undefined}
        aria-activedescendant={shown ? `${listId}-${active}` : undefined}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
          setActive(0);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
      />
      {shown && (
        <Overlay>
        <ul id={listId} ref={listRef} role="listbox" className="combobox__list" aria-label={t('itemPicker.list')} style={place ?? UNPLACED}>
          {offerCreate ? (
            <li
              id={`${listId}-0`}
              role="option"
              aria-selected={active === 0}
              className={`combobox__option${active === 0 ? ' combobox__option--active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(0);
              }}
            >
              {t('itemPicker.create')}
            </li>
          ) : (
            matches.map((item, index) => (
              <li
                key={item.id}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={active === index}
                className={`combobox__option${active === index ? ' combobox__option--active' : ''}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(index);
                }}
                onMouseEnter={() => setActive(index)}
              >
                <span className="combobox__label">{item.name}</span>
                {item.sku !== null && item.sku !== undefined && item.sku !== '' && <span className="combobox__trailing">{item.sku}</span>}
              </li>
            ))
          )}
        </ul>
        </Overlay>
      )}
    </div>
  );
}
