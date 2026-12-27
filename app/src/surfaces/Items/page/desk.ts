/** What every part of the page is handed: the item, what may be done with it, and the ways to do it. */
import type { Item } from '../model';
import type { TabId } from './catalogue';
import type { Refusal } from './InPlace';
import type { FieldRoom, ItemField, ItemPatch } from './itemFields';
import type { Look } from './useItemRecord';

export interface Desk {
  workspaceId: string;
  room: FieldRoom;
  item: Item;
  isNew: boolean;
  /** Changes with the record, not when a new one gets its number: a field being typed in keeps its caret. */
  seat: number;
  canEdit: boolean;
  /** `wait` until the engine has said whether this person may see what goods cost. */
  costs: 'wait' | 'yes' | 'no';
  /** Every field the item has here, in the list's order. */
  fields: readonly ItemField[];
  /** Stores one field. Answers why it was refused, or null. */
  store: (field: ItemField, patch: ItemPatch, seen: Look) => Promise<Refusal | null>;
  /** What stands on the page now. */
  look: () => Look;
  /** Null when that tab is not there. */
  door: (tab: TabId) => (() => void) | null;
  pinned: (id: string) => boolean;
  pin: (id: string, on: boolean) => void;
  /** Opens who changed this field; null where the history does not know it. */
  changes: (id: string) => (() => void) | null;
  /** The field whose changes stand open. */
  changesOf: string | null;
  say: (text: string) => void;
  /** Said at this item, also when another one is open by then: what was asked, and why it was refused. */
  refused: (what: string, why: string) => void;
}
