// @ts-nocheck
/** The measured table of `item-price-oracle.mjs`: `update_item`, a set costs the sum of its parts. */
import test from 'node:test';

import { holds } from './item-price-oracle.mjs';

holds(test, 'update_item', { sum: [['SET', 'SET-G'], ['SET-EUR', 'SET-EUR-G']] }, ['R3', 'R4', 'R5']);
