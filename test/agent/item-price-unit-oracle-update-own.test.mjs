// @ts-nocheck
/** The measured table of `item-price-oracle.mjs`: `update_item`, a set has its own price. */
import test from 'node:test';

import { holds } from './item-price-oracle.mjs';

holds(test, 'update_item', { own: [['PIECE', 'PIECE-G'], ['PACK', 'PACK-G'], ['CRATE', 'PACK-ROW', 'SET-G']] }, ['R1', 'R2', 'R4', 'R5']);
