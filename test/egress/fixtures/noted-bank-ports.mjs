// E07 test support: the ports module the `till up` sync worker loads instead of the private wire
// (`resolveWorkerPorts`, see `src/api/bank-sync-worker.ts`). It puts the SYNTHETIC in-process bank of
// `ebics-support.mjs` behind the worker, and sends every order through the host's own `notedWire`
// first, exactly where the live wire sits in production (`buildEbicsPorts`). So the note is written
// by the shipped wrapper, inside the worker thread, and has to cross to the main thread to be seen.
//
// Synthetic by construction (CLAUDE.md, private data never ships): the containers are built by the
// test from `ebics-support.mjs` (invented IBANs, amounts and references); the bank host is invented.

import { mockBank } from '../../banking/ebics-support.mjs';
import { notedWire } from '../../../dist/api/host-runtime.js';

export function resolveWorkerPorts({ containersBase64 = [] } = {}) {
  const bank = mockBank();
  for (const c of containersBase64) bank.offer(Buffer.from(c, 'base64'));
  const dial = notedWire(() => ({ ok: true, responseBase64: '' }));
  const through = (name, orderType) => (req) => {
    dial({ connection: req.connection, orderType });
    return bank.port[name](req);
  };
  return {
    ebicsTransport: {
      ...bank.port,
      hostVersions: through('hostVersions', 'HEV'),
      fetchBankKeys: through('fetchBankKeys', 'HPB'),
      download: through('download', 'BTD'),
      acknowledge: through('acknowledge', 'BTD-ACK'),
    },
  };
}
