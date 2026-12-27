/**
 * O01 §2e: the process of the old TILL for `repair-switch.test.mjs`: the real guard with the real `till up`, short
 * deadlines, and a way in for the test (its own channel) in place of the installer, which hands over the same run.
 * Started by the suite, never by itself. `SWITCH_TEST` carries {limits, up, execPath}.
 */
import { guardUp } from '../../dist/api/up-guard.js';

const config = JSON.parse(process.env.SWITCH_TEST ?? '{}');
delete process.env.SWITCH_TEST;
const send = (/** @type {unknown} */ m) => void process.send?.(m, undefined, undefined, () => undefined);

const guard = await guardUp(config);
process.on('message', (/** @type {any} */ m) => {
  if (m.do === 'switch') send({ took: guard.handOver(m.run, m.book) });
  if (m.do === 'memory') send({ rss: process.memoryUsage().rss, heap: process.memoryUsage().heapUsed });
  if (m.do === 'env') send({ heldBy: process.env.TILL_HELD_BY ?? null });
});
send({ up: true, heldBy: process.env.TILL_HELD_BY ?? null });
