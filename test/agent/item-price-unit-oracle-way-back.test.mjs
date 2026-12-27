// @ts-nocheck
/** The measured table of `item-price-oracle.mjs`: the way back of an `items_upsert`, every kit mode. */
import test from 'node:test';

import { holds } from './item-price-oracle.mjs';

holds(test, 'items_bulk_update', { own: [['PIECE', 'PIECE-G'], ['PACK', 'PACK-G'], ['CRATE', 'PACK-ROW', 'SET-G']], sum: [['SET', 'SET-G'], ['SET-EUR', 'SET-EUR-G']], sum_discounted: [['SET', 'SET-G'], ['SET-EUR', 'SET-EUR-G']] }, ['R1', 'R3', 'R4', 'R5']);
