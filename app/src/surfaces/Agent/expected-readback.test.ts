import { expect, it } from 'vitest';

import { argumentRows } from './vorschlagDetails';

const said = (args: Record<string, unknown>) => argumentRows(((key: string) => key) as never, 'de-CH', args).map((r) => r.value).join(' | ');

it('the card of a proposal names the new values, not the ones the agent saw before (`expected`)', () => {
  expect(said({ itemId: 'item_1', patch: { defaultUnitPriceMinor: 41000 }, expected: { defaultUnitPriceMinor: 39000 } })).toBe(said({ itemId: 'item_1', patch: { defaultUnitPriceMinor: 41000 } }));
  expect(said({ itemId: 'item_1', supplierContactIds: ['Muster AG'], expected: ['Beispiel GmbH'] })).not.toContain('Beispiel GmbH');
});
