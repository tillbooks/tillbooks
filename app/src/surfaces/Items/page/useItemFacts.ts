/** What the card says beside the record itself: further units, the main supplier, its own bin per warehouse. */
import { useMemo } from 'react';

import { useSetting } from '../../../lib/useSetting';
import type { Item } from '../model';
import { useFigures, type Figures } from './figures/useFigures';
import type { FurtherUnit } from './itemFields';
import { rows, useRead, type Read } from './useRead';

const units = (body: Record<string, unknown>): FurtherUnit[] | null => (body.enabled === true ? rows<FurtherUnit>(body.units).map((u) => ({ unit: u.unit, num: u.num, den: u.den, gtin: u.gtin ?? null })) : null);
const comingNumber = (body: Record<string, unknown>): string => (typeof body.nextNumber === 'string' ? body.nextNumber : '');
const supplierId = (body: Record<string, unknown>): string | null => (body.preferredSupplierId as { value?: string | null } | undefined)?.value ?? null;
export const namesOf = (body: Record<string, unknown>): ReadonlyMap<string, string> => new Map(rows<{ id: string; name: string }>(body.contacts).map((c) => [c.id, c.name]));
const sites = (body: Record<string, unknown>) => rows<{ defaultLocationId?: string | null }>(body.sites).flatMap((s) => (typeof s.defaultLocationId === 'string' ? [s.defaultLocationId] : []));
const places = (body: Record<string, unknown>): ReadonlyMap<string, string> => new Map(rows<{ id: string; name: string }>(body.locations).map((l) => [l.id, l.name]));

/** Why a value is not there: its read is not in yet, or it failed. A dash is only for a value that is known to be empty. */
export type Unsure = Readonly<Record<string, 'wait' | 'failed'>>;
const lack = (...reads: readonly Read<unknown>[]): 'wait' | 'failed' | null => (reads.some((r) => r.at === 'error' || r.at === 'denied') ? 'failed' : reads.some((r) => r.at === 'wait') ? 'wait' : null);

export interface ItemFacts {
  unsure: Unsure;
  units: readonly FurtherUnit[] | null;
  mainSupplier: string;
  nextNumber: string;
  bins: string | null;
  figures: Figures;
}

/** `parts`: what the item's set is made of; null while that is not known. `costs`: this person may see what goods cost. */
export function useItemFacts(workspaceId: string, item: Item | null, parts: readonly unknown[] | null, costs: boolean): ItemFacts {
  const id = item === null || item.id === '' ? null : item.id;
  const several = useSetting(workspaceId, 'items.units') === 'on';
  const perWarehouse = useSetting(workspaceId, 'items.site_records') === 'on';
  const one = id === null ? null : { workspaceId, itemId: id };
  const unitRead = useRead('item_unit_list', several ? one : null, units).read;
  const range = item === null || id !== null ? null : { workspaceId, ...(item.kind ? { kind: item.kind } : {}), ...(item.categoryId ? { categoryId: item.categoryId } : {}), ...(item.variantOfId ? { variantOfId: item.variantOfId } : {}) };
  const numberRead = useRead('item_number_ranges', range, comingNumber).read;
  const supplierRead = useRead('item_resolve', one, supplierId).read;
  const supplier = supplierRead.at === 'ok' ? supplierRead.value : null;
  const contactRead = useRead('list_contacts', supplier === null ? null : { workspaceId }, namesOf).read;
  const siteRead = useRead('item_site_list', perWarehouse ? one : null, sites).read;
  const placeRead = useRead('location_list', siteRead.at === 'ok' && siteRead.value.length > 0 ? { workspaceId } : null, places).read;
  const figures = useFigures(workspaceId, id, item, parts, costs);
  // Turned off elsewhere and heard of only with the price: the further units go with it.
  const only = item?.unitPrice ? figures.priceUnit.at === 'ok' && figures.priceUnit.value !== item.unitPrice : false;
  return useMemo(() => {
    const unsure: Record<string, 'wait' | 'failed'> = {};
    const mark = (why: 'wait' | 'failed' | null, ...fields: string[]) => {
      if (id !== null && why !== null) for (const f of fields) unsure[f] = why;
    };
    mark(lack(supplierRead, ...(supplier === null ? [] : [contactRead])), 'purch.main_supplier');
    if (several) mark(lack(unitRead), 'pack.gtin', 'pack.factor');
    if (perWarehouse) mark(lack(siteRead, ...(siteRead.at === 'ok' && siteRead.value.length > 0 ? [placeRead] : [])), 'stock.default_bin');
    mark(lack(figures.unitPrice, figures.cost), 'own.margin');
    // While it is read the amount stands without its unit; one that cannot be read is said.
    if (lack(figures.priceUnit) === 'failed') mark('failed', 'sales.list_price');
    return {
      unsure,
      units: only ? null : several && unitRead.at === 'ok' ? unitRead.value : several && (id === null || unitRead.at !== 'ok') ? [] : null,
      mainSupplier: supplier !== null && contactRead.at === 'ok' ? (contactRead.value.get(supplier) ?? '') : '',
      nextNumber: numberRead.at === 'ok' ? numberRead.value : '',
      bins: !perWarehouse ? null : siteRead.at === 'ok' && placeRead.at === 'ok' ? siteRead.value.map((x) => placeRead.value.get(x) ?? '').filter((x) => x !== '').join(', ') : '',
      figures,
    };
  }, [several, unitRead, id, supplierRead, supplier, contactRead, perWarehouse, siteRead, placeRead, numberRead, figures, only]);
}
