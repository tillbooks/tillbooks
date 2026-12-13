/**
 * Type-level test, run by `npm run typecheck` (critic W9): OD-2 is compile-enforced at the seam. The
 * keystore port's `sign` takes `purpose: 'authentication'` only, so no caller can ask it for an
 * electronic-signature (A005) signature: OD-2 keeps no ES private key, and the wire never needs one.
 * If the union is ever widened again, the `@ts-expect-error` below stops being an error and the
 * typecheck fails.
 */

import type { EbicsKeystorePort, EbicsSigningKeystore } from '../../src/ebics-wire/types/core-contract.js';

declare const keystore: EbicsSigningKeystore;
const data = new Uint8Array(32);

keystore.sign({ keyRef: 'k', purpose: 'authentication', data });

// @ts-expect-error: OD-2, the seam cannot ask for an ES signature.
keystore.sign({ keyRef: 'k', purpose: 'electronicSignature', data });

// @ts-expect-error: nor for a signature with the encryption key.
keystore.sign({ keyRef: 'k', purpose: 'encryption', data });

// A core keystore written against the wider contract-2 shape still satisfies the port (a method's
// parameter is checked bivariantly), so narrowing the seam breaks no implementer; it only stops callers.
const olderImplementer: Pick<EbicsKeystorePort, 'sign'> = {
  sign(_req: { keyRef: string; purpose: 'authentication' | 'electronicSignature'; data: Uint8Array; hash?: 'sha256' }): Uint8Array | null {
    return null;
  },
};
void olderImplementer;
