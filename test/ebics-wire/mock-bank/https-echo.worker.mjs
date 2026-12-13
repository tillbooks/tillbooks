// A local https server for the sync-http bridge tests, run in its OWN worker thread.
//
// It MUST be off the main thread: the bridge freezes the calling thread's event loop in Atomics.wait
// for the whole request/response, so an in-process server on the main thread would never accept the
// connection and the two would deadlock (see sync-http.ts "OPERATIONAL PROPERTY"). This mirrors
// production, where the bank is a separate remote process.
//
// Behaviour is chosen by the request PATH so a synchronous caller needs no side channel:
//   /echo     -> 200 with the request body verbatim (the default for any other path too)
//   /prefix   -> 200 with "echo:" + body
//   /headers  -> 200 with JSON of the request headers
//   /fixed    -> 200 with the bytes "ok"
//   /hang     -> accept the request, never respond (exercises the bridge timeout)

import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

const key = readFileSync(workerData.keyPath);
const cert = readFileSync(workerData.certPath);

const server = createServer({ key, cert }, (req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/hang') return; // never respond
    if (path === '/status500') {
      res.writeHead(500, { 'Content-Type': 'text/html' });
      res.end('<html>proxy error</html>');
      return;
    }
    let out;
    if (path === '/prefix') out = Buffer.concat([Buffer.from('echo:'), body]);
    else if (path === '/headers') out = Buffer.from(JSON.stringify(req.headers));
    else if (path === '/fixed') out = Buffer.from('ok');
    else out = body; // /echo and everything else: verbatim
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(out);
  });
});

server.listen(0, '127.0.0.1', () => {
  parentPort.postMessage({ port: server.address().port });
});
