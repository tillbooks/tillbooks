/**
 * What the company's form says about this page (G23). A group the company or the person hid is nowhere; one that only the standard
 * keeps off (Notiz, Typ) stands in «Stammdaten» and in «Felder», never on the first page by itself. A required field cannot be
 * emptied, and a draft becomes active once all of them are filled.
 */
import type { ItemForm } from '../ItemEditor';
import { FIELDS, type FieldRoom, type ItemField, type ItemPatch } from './itemFields';

export interface FormRules {
  hides: (group: string) => boolean;
  requires: (field: ItemField) => boolean;
}

export function formRules(form: ItemForm | null, mine: readonly string[]): FormRules {
  const off = new Set((form?.groups ?? []).filter((g) => g.hiddenBy === 'workspace' || (g.personMayHide && g.hiddenBy !== 'standard' && mine.includes(g.key))).map((g) => g.key));
  const must = new Set((form?.groups ?? []).filter((g) => !off.has(g.key)).flatMap((g) => g.fields.filter((f) => f.requiredBy === 'workspace').map((f) => f.key)));
  return { hides: (group) => off.has(group), requires: (field) => field.form !== undefined && must.has(field.form[1]) };
}

/** The fields this item has here: the form shows them, and the book keeps them. */
export const fieldsOf = (room: FieldRoom, rules: FormRules): ItemField[] => FIELDS.filter((f) => (f.form === undefined || !rules.hides(f.form[0])) && (f.has?.(room) ?? true));

/** The required fields that would stand empty after `patch`. A number the engine gives a new item by itself is not missing. */
export function missing(room: FieldRoom, rules: FormRules, patch: ItemPatch = {}): ItemField[] {
  const after: FieldRoom = { ...room, item: { ...room.item, ...(patch as Partial<FieldRoom['item']>) } };
  return fieldsOf(after, rules).filter((f) => rules.requires(f) && f.edit !== undefined && f.value(after) === '' && !(f.id === 'base.number' && room.nextNumber !== ''));
}
