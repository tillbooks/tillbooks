// @ts-nocheck
/** The measured table of `item-price-oracle.mjs`: `update_item`, a set costs the sum less its discount. */
import test from 'node:test';

import { holds } from './item-price-oracle.mjs';

holds(test, 'update_item', { sum_discounted: [['SET', 'SET-G'], ['SET-EUR', 'SET-EUR-G']] }, ['R3', 'R4', 'R5']);
