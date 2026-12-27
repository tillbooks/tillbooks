/**
 * D04.4b (spec D04 §4.11, rule 1): THE ONE DOOR. Every price TILL works out for a customer is asked here.
 *
 * Piece A: the door is the resolver. It hands the question and the options on as they came and returns the resolver's
 * own answer, the same object: not one key and not one Rappen different, and it reads no rule. In piece B the rules
 * that count are applied here and nowhere else.
 *
 * Past the door, by name: the till and the shop (their prices include VAT). `test/sales/charged-price-walk.test.mjs`
 * walks the sources and refuses any other caller of the resolver.
 */
import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { resolvePriceDetailed, shapePrice, type ResolvePriceInput } from './priceLists.js';

export type ChargedPriceOptions = NonNullable<Parameters<typeof resolvePriceDetailed>[2]>;

export function chargedPrice(ctx: WorkspaceContext, question: ResolvePriceInput, opts: ChargedPriceOptions = {}): Result {
  return resolvePriceDetailed(ctx, question, opts);
}

/** `price_resolve`: the door's answer in the shape of the verb. */
export function chargedPriceAnswer(ctx: WorkspaceContext, question: ResolvePriceInput): Result {
  return shapePrice(question, chargedPrice(ctx, question));
}
