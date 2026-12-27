/**
 * The filters of a list that no column head covers (a saved view, replaced offers). They stand behind «Weitere Filter» at the
 * heads, and a set one shows as a chip beside the search. With the heads' filters off (`tables.header_filter`) the page keeps
 * them under «Filter» beside the search (`FilterBar`, `facets`).
 */
import { FacetChip, type FilterFacet } from '../FilterBar';
import type { MoreFilter } from '../HeaderFilter';

export const moreOf = (facets: readonly FilterFacet[]): MoreFilter[] =>
  facets.flatMap((f) =>
    f.options.map((o) => ({
      key: `${f.key}:${o.value}`,
      ...(f.options.length > 1 || f.label !== o.label ? { group: f.label } : {}),
      label: o.label,
      checked: f.value === o.value,
      onSelect: () => f.onChange(f.value === o.value ? null : o.value),
    })),
  );

export function SetFacets({ facets }: { facets: readonly FilterFacet[] }) {
  return (
    <>
      {facets
        .filter((f) => f.value !== null)
        .map((f) => (
          <FacetChip key={f.key} label={f.options.find((o) => o.value === f.value)?.label ?? f.label} onRemove={() => f.onChange(null)} />
        ))}
    </>
  );
}
