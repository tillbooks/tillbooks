/**
 * «The size decides» on the item list: the columns that may leave a row for want of room, because the item it opens shows the same
 * (`docs/planning/design/size-decides.md`, R8). Everything not named here stays: number, stock, price, VAT code.
 *
 * WHERE A ROW LEADS. The work surface shows all five, to a reader too. The form (`items.page_layout = classic`) shows them to who may
 * write; a reader gets name, number, price and the category there. The sheet beside the list (`items.record_open = sheet`, for who may
 * write) has no box with the figures. All of them leave out what the company's form or the person hides.
 */
import type { ItemForm } from './ItemEditor';
import { formRules } from './page/formRules';

export interface ItemPlace {
  /** The company's form; null: not read, and nobody knows what the item shows. */
  form: ItemForm | null;
  /** The groups the person hides. */
  mine: readonly string[];
  mayWrite: boolean;
  recordOpen: string;
  pageLayout: string;
}

export type SpareItemColumn = 'category' | 'unit' | 'quantity' | 'turnover' | 'margin';

export function spareItemColumns({ form, mine, mayWrite, recordOpen, pageLayout }: ItemPlace): ReadonlySet<SpareItemColumn> {
  if (form === null) return new Set();
  const rules = formRules(form, mine);
  const sheet = mayWrite && recordOpen === 'sheet';
  const readersForm = !mayWrite && pageLayout === 'classic';
  return new Set<SpareItemColumn>([
    ...(rules.hides('category') ? [] : ['category' as const]),
    ...(rules.hides('sales') || readersForm ? [] : ['unit' as const]),
    ...(rules.hides('figures') || readersForm || sheet ? [] : (['quantity', 'turnover', 'margin'] as const)),
  ]);
}
