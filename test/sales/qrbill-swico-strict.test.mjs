// @ts-check
/**
 * Critic F2 on 505bada8c, class "the builder trusts its input": buildSwicoS1 trims its values, refuses impossible
 * dates and reversed /31/ ranges, and checks the /32/, /33/ and /40/ syntax (Swico S1 v1.2), with every problem
 * named by field through validateSwicoS1 and thrown by the builder; nothing is ever silently omitted. Inputs of the
 * invoice's shape still build byte for byte as before.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSwicoS1, validateSwicoS1, SwicoS1InputError } from '../../dist/core/sales/index.js';

test('values are trimmed before they are written', () => {
  assert.equal(buildSwicoS1({ invoiceNumber: ' 12 ', customerReference: '  PO 7 ' }), '//S1/10/12/20/PO 7');
  assert.equal(buildSwicoS1({ invoiceDate: ' 2026-03-31 ', paymentConditions: ' 0:30 ' }), '//S1/11/260331/40/0:30');
});

test('an impossible date is refused by field, never written as digits', () => {
  for (const bad of ['2026-13-45', '2026-02-30', '2025-02-29', '2026-00-10', '26-03-01', 'soon']) {
    assert.deepEqual(validateSwicoS1({ invoiceDate: bad }), [{ field: 'invoiceDate', reason: 'invalid_date' }], bad);
    assert.throws(() => buildSwicoS1({ invoiceDate: bad }), SwicoS1InputError, bad);
    assert.deepEqual(validateSwicoS1({ vatDate: bad }), [{ field: 'vatDate', reason: 'invalid_date' }], bad);
  }
  assert.equal(buildSwicoS1({ invoiceDate: '2024-02-29' }), '//S1/11/240229');
});

test('a /31/ range whose end lies before its start is refused', () => {
  assert.deepEqual(validateSwicoS1({ vatDate: { start: '2026-06-30', end: '2026-01-01' } }), [{ field: 'vatDate', reason: 'reversed_range' }]);
  assert.throws(() => buildSwicoS1({ vatDate: { start: '2026-06-30', end: '2026-01-01' } }), SwicoS1InputError);
  assert.equal(buildSwicoS1({ vatDate: { start: '2026-01-01', end: '2026-01-01' } }), '//S1/31/260101260101');
});

test('/32/, /33/ and /40/ are checked against the Swico syntax', () => {
  for (const ok of ['8.1', '0', '8.1:1000', '8.1:1000;2.6:51.20', '8.1:-12.50']) assert.deepEqual(validateSwicoS1({ vatRatePercent: ok }), [], ok);
  for (const bad of ['8,1', '8.1%', '8.1:', ':100', '8.1:100;', '8.1;2.6', 'acht']) {
    assert.deepEqual(validateSwicoS1({ vatRatePercent: bad }), [{ field: 'vatRatePercent', reason: 'invalid_syntax' }], bad);
  }
  for (const ok of ['7.7:48.12', '7.7:48.12;2.5:1.20']) assert.deepEqual(validateSwicoS1({ vatImport: ok }), [], ok);
  for (const bad of ['7.7', '7.7:', 'x:1']) assert.deepEqual(validateSwicoS1({ vatImport: bad }), [{ field: 'vatImport', reason: 'invalid_syntax' }], bad);
  for (const ok of ['0:30', '2:10;0:30', '1.5:10']) assert.deepEqual(validateSwicoS1({ paymentConditions: ok }), [], ok);
  for (const bad of ['30', '0:30.5', '0:30;', 'net 30']) {
    assert.deepEqual(validateSwicoS1({ paymentConditions: bad }), [{ field: 'paymentConditions', reason: 'invalid_syntax' }], bad);
  }
  assert.throws(() => buildSwicoS1({ invoiceDate: '2026-13-01', vatRatePercent: '8,1' }), (err) => {
    assert.ok(err instanceof SwicoS1InputError);
    assert.deepEqual(err.issues.map((i) => i.field), ['invoiceDate', 'vatRatePercent']);
    return true;
  });
});

test('inputs of the invoice shape build exactly as before', () => {
  assert.equal(
    buildSwicoS1({
      invoiceNumber: 'R-2026-0001',
      invoiceDate: '2026-03-31',
      vatNumber: 'CHE-106.017.086 MWST',
      vatRatePercent: '8.1:1000.00;2.6:51.20',
      paymentConditions: '0:30',
    }),
    '//S1/10/R-2026-0001/11/260331/30/106017086/32/8.1:1000.00;2.6:51.20/40/0:30',
  );
  assert.equal(buildSwicoS1({ invoiceNumber: 'R-2026-0002', invoiceDate: '2026-03-31', vatNumber: null, vatRatePercent: null, paymentConditions: null }), '//S1/10/R-2026-0002/11/260331');
});
