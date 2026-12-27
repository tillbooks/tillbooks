/**
 * US-A11.25 (sales error S9): the refusal of a missing or inadmissible exchange rate names `fxRate` only where the called
 * verb has the field. The engine words what is always true ("record one with record_exchange_rate"); the way out that
 * depends on the verb is added at the one place that knows the verb, read off its own schema.
 */
import type { JsonSchema } from './registry.js';
import { READ_BACK } from './input-boundary.js';

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Whether a caller may state a rate: the field at any depth (a line, a patch), a read-back one never. */
export function takesRate(schema: JsonSchema): boolean {
  const walk = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(walk);
    if (!isObject(node)) return false;
    const { properties } = node;
    if (isObject(properties) && isObject(properties.fxRate) && properties.fxRate.description !== READ_BACK.description) return true;
    return Object.values(node).some(walk);
  };
  return walk(schema);
}

const RECORD_A_RATE = /: record (?:one|the rate for this basis) with record_exchange_rate(?: or import_exchange_rates)?$/;

/** The refusal with the second way out, for a verb that has it; every other answer as it is. */
export function withRateField<R>(result: R): R {
  if (!isObject(result) || result.ok !== false || typeof result.reason !== 'string' || !RECORD_A_RATE.test(result.reason)) return result;
  if (result.error !== 'needs_fx_rate' && result.error !== 'fx_method_not_elected') return result;
  return { ...result, reason: `${result.reason}, or pass fxRate explicitly` } as R;
}
