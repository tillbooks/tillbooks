/** The owner's picks of 24.12.2026 in Einkauf, as a person's choices. Synthetic data only. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { prefDef } from '../../dist/core/customization/prefDefs/index.js';

test('an earlier price and a call-off: the pick is the default, the way before it stays', () => {
  for (const [key, ...values] of [['purchasing.last_price_take', 'row', 'read'], ['purchasing.call_off_in', 'agreement', 'form']]) {
    const d = prefDef(String(key));
    assert.deepEqual([d?.schema, d?.default, d?.scope, d?.area.id], [{ type: 'enum', values }, values[0], 'person', 'purchasing'], String(key));
    for (const v of values) assert.ok(d?.valueLabels?.[v]?.en && d.valueLabels[v]['de-CH'], `${key}: ${v}`);
  }
});
