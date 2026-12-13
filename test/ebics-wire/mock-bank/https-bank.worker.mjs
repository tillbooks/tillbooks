// The stateful H005 mock bank (mock-bank.mjs) served behind a REAL local https server, in its own
// worker thread. This is the "thin https variant of the same handler" the design calls for (section
// 6b / R0): it lets a full EBICS ceremony run through the DEFAULT synchronous bridge over a real
// socket, not the in-process HttpPort the protocol unit tests inject.
//
// It runs off the main thread on purpose: the sync bridge freezes the calling thread while a request
// is in flight, so the bank must answer from a different thread (see sync-http.ts).

import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

import { createMockBank } from './mock-bank.mjs';
import { buildZip } from './zip.mjs';
import { statementChain, syntheticIban } from '../support/camt053.mjs';

const key = readFileSync(workerData.keyPath);
const cert = readFileSync(workerData.certPath);

const bank = createMockBank({ freshKeys: true });
// Offer one synthetic statement container so the ceremony exercises BTD and the deferred receipt.
const chain = statementChain({ iban: syntheticIban(99), firstSeq: 1, firstDate: '2026-10-01', opening: 0, days: [{ entries: [{ minor: 500 }] }] });
bank.offerStatements(buildZip(chain.map((s) => ({ name: s.name, data: s.bytes })), { deflate: true }));

const server = createServer({ key, cert }, (req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let out;
    try {
      out = bank.handle(Buffer.concat(chunks));
    } catch (err) {
      // A thrown handler (e.g. fault injection) becomes a dropped connection, which the client sees
      // as an ambiguous transport failure: exactly the BTU transmit_in_doubt path.
      res.destroy(err);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/xml; charset=UTF-8' });
    res.end(Buffer.from(out));
  });
});

server.listen(0, '127.0.0.1', () => {
  parentPort.postMessage({ port: server.address().port });
});
