# Test vectors of the EBICS wire

Everything here is synthetic. No file carries a real subscriber, account, key or statement.

| Path | What | Origin |
|---|---|---|
| `ebics.h000.hev-request.xml`, `ebics.h000.hev-response.xml` | the HEV request and an answer listing H004 and H005 | written to the EBICS HEV schema (`http://www.ebics.org/H000`) |
| `golden/requests/*.xml`, `golden/requests/signed-info.json` | four signed request shapes with their digest, canonical SignedInfo and signature | built by the wire's own request builders from `golden/inputs.mjs`, signed by an independent implementation (the JDK's Apache Santuario, `../golden-tool/Golden.java`) |
| `golden/responses/*.xml` | four bank answers in awkward but valid shapes, signed the same way | hand-shaped in `golden/inputs.mjs` |
| `golden/public-keys.json` | the public halves of the two synthetic keys the golden vectors were signed with | `../golden-tool/generate.mjs` |

The statements the mock bank serves are generated inside the tests (`../support/camt053.mjs`). The
loopback TLS certificate is generated at test time (`../support/tls.mjs`). No private key is committed.

`node test/ebics-wire/golden-tool/generate.mjs` (after `npm run build`, needs a JDK) makes a fresh key
pair and rewrites the vectors and `public-keys.json` together.
