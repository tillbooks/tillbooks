/**
 * Re-record `app/src/surfaces/Accounts/accounts-figures.fixture.json` from the live engine.
 *
 *   npm run build && node test/accounts/capture-studio-accounts-figures.mjs
 */
import { writeFileSync } from 'node:fs';

import { liveAccountsFigures } from './studio-accounts-figures-world.mjs';

const TARGET = new URL('../../app/src/surfaces/Accounts/accounts-figures.fixture.json', import.meta.url);
writeFileSync(TARGET, `${JSON.stringify(liveAccountsFigures(), null, 1)}\n`, 'utf8');
process.stdout.write(`captured ${TARGET.pathname}\n`);
