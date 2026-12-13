/**
 * The type surface the wire shares with the TILL core (contract version 2, A36).
 *
 * The wire implements these types and imports nothing from the core; the core never imports the wire
 * statically (D108, D266: one seam, `src/api/host-runtime.ts`). The types are a copy of the core's own
 * (`src/core/context.ts`, `src/core/banking/ebics/transport-https.ts`), kept here so the wire stays
 * self-contained. A mismatch is a compile error at the seam, which is the point.
 *
 * Contract version 2 (A36, download only) changes the wire request and result:
 *  - order types: HEV, INI, HIA, HPB, BTD, BTD-ACK. INI and HIA are SEPARATE legs (A36 section 4.2:
 *    a leg is confirmed only by 000000, and a retry resends only the unconfirmed leg). BTU, SPR, PSR
 *    and HAC are gone (`unknown_order_type`, nothing posted);
 *  - BTD returns the bank's TransactionID beside the ZIP container; BTD-ACK takes that TransactionID
 *    and an explicit receipt code (0 positive after a durable commit, 1 negative after a failed one);
 *  - every bank answer comes back RAW as `codes: { technical, business }`; the core decides;
 *  - a response that fails authentication is `untrusted_response` with a `detail`, never a code.
 * The module exports `WIRE_CONTRACT_VERSION = 2` so the host can refuse an older or newer build.
 */

/** A per-connection handle the seam passes to the wire (no key material travels here). */
export interface EbicsConnectionRef {
  hostUrl: string;
  hostId: string;
  partnerId: string;
  userIdEbics: string;
  protocolVersion: string; // always 'H005' (A36 D-A36.1)
  keyRef: string; // opaque locator into the keystore; never key material
  /**
   * The bank key set the core PINNED after a human compared it with the bank's published values.
   * Required for every authenticated order: the wire refuses bank keys that do not hash to it, and
   * verifies every authenticated response with the pinned X002 key only (A36 D-A36.4).
   */
  bankKeyHashes?: EbicsKeyHashes | null | undefined;
}

export type EbicsKeyPurpose = 'electronicSignature' | 'authentication' | 'encryption';

/**
 * SHA-256 fingerprints of the public keys, as the core hashes them (sha256 over SPKI DER, lowercase
 * hex), plus the two optional per-purpose maps: `certificateHashes` (SHA-256 over the X.509
 * certificate DER, what ZKB prints on its "H005 mit Zertifikat" row) and `keyHashes` (the classic
 * EBICS key hash, EBICS 2.5 section 4.4.1.2.3). A bank pin carries '' for `electronicSignature`.
 */
export interface EbicsKeyHashes {
  electronicSignature: string;
  authentication: string;
  encryption: string;
  certificateHashes?: Partial<Record<EbicsKeyPurpose, string>> | undefined;
  keyHashes?: Partial<Record<EbicsKeyPurpose, string>> | undefined;
}

/** One BTF service description. The wire accepts only EOP / CH / ZIP / camt.053 version 08. */
export interface EbicsBtf {
  serviceName: string;
  msgName: string;
  scope?: string | undefined;
  msgVersion?: string | undefined;
  containerType?: string | undefined;
}

/** The two EBICS return-code levels, raw: header/mutable (technical) and body (business). */
export interface EbicsReturnCodes {
  technical: string | null;
  business: string | null;
}

export type EbicsTransactionPhase = 'Initialisation' | 'Transfer' | 'Receipt';

export type EbicsWireOrderType = 'HEV' | 'INI' | 'HIA' | 'HPB' | 'BTD' | 'BTD-ACK';

export interface EbicsWireRequest {
  connection: EbicsConnectionRef;
  orderType: string;
  /** BTD only: absent, or exactly the statement BTF (anything else is `btf_refused`). */
  btf?: EbicsBtf | undefined;
  /** Unused since contract 2; tolerated so an older caller's shape still type-checks. */
  bodyBase64?: string | undefined;
  /** BTD-ACK: the bank TransactionID a BTD returned. */
  transactionId?: string | undefined;
  /** BTD-ACK: 0 = positive (the data is durably committed), 1 = negative (the commit failed). */
  receiptCode?: 0 | 1 | undefined;
}

/**
 * Why a wire call did not complete. `bank_code` carries `codes`; `untrusted_response` and
 * `protocol_error` carry a `detail`. The rest are pre-wire refusals (nothing was sent) or transport.
 *  - `bank_code`: the bank answered (authenticated where EBICS signs the answer) with a code that is
 *    not the phase's success; the core reads `codes` by level and `phase`.
 *  - `untrusted_response`: an authenticated response failed the strict parse, its AuthSignature
 *    against the pinned X002 key, the encryption-digest check, the TransactionID or SegmentNumber
 *    echo, the replay check, the 16-byte transaction key, or the order-data integrity (inflate, ZIP
 *    CRC). Nothing from it is returned; its raw bytes go to the untrusted-bytes folder.
 *  - `protocol_error`: not an EBICS document at all, or an unsigned-by-design answer (INI, HIA, HPB,
 *    HEV) or a verified one whose content cannot be used. Its raw bytes go to the same folder (a
 *    refused HPB also keeps its decrypted order data, public keys only), so a refusal leaves evidence.
 *  - `transport_error`: DNS, TCP, TLS, timeout, a non-2xx HTTP status.
 *  - pre-wire: `keystore_unavailable`, `certificate_missing` (no certificate, or one the wire will not
 *    send: not an RSA key of 2048 bits or more, certifying another key, not self-signed, a CA, another
 *    keyUsage than A36 section 4.2's, not yet valid or not valid to 9999-12-31; the detail names the
 *    purpose and why), `bank_keys_unverified` (no pin, or the
 *    bank's current keys do not hash to it), `btf_refused`, `unknown_transaction`, `invalid_request`,
 *    `extra_trust_anchor_refused`, `unknown_order_type`, `unsupported_ebics_version` (HEV without
 *    H005), `internal_error`.
 */
export type EbicsWireFailureReason =
  | 'bank_code'
  | 'untrusted_response'
  | 'protocol_error'
  | 'transport_error'
  | 'keystore_unavailable'
  | 'certificate_missing'
  | 'bank_keys_unverified'
  | 'btf_refused'
  | 'unknown_transaction'
  | 'invalid_request'
  | 'extra_trust_anchor_refused'
  | 'unknown_order_type'
  | 'unsupported_ebics_version'
  | 'internal_error';

export type EbicsUntrustedDetail =
  | 'structure_refused'
  | 'signature_missing'
  | 'signature_invalid'
  | 'signature_algorithm_refused'
  | 'not_for_this_subscriber'
  | 'not_for_this_transaction'
  | 'replayed_transaction'
  | 'transaction_key_invalid'
  | 'order_data_integrity';

export interface EbicsWireSuccess {
  ok: true;
  /** HPB: the decrypted HPBResponseOrderData; BTD: the verified ZIP container; otherwise ''. */
  responseBase64: string;
  /** BTD and BTD-ACK: the bank's TransactionID (the receipt handle). */
  transactionId?: string;
  codes?: EbicsReturnCodes;
}

export interface EbicsWireFailure {
  ok: false;
  reason: EbicsWireFailureReason | string;
  /** `bank_code`: the raw codes. Never present on `untrusted_response`: unverified codes mean nothing. */
  codes?: EbicsReturnCodes;
  phase?: EbicsTransactionPhase;
  /** `untrusted_response`: an `EbicsUntrustedDetail`; otherwise a short diagnostic. */
  detail?: string;
}

export type EbicsWireResult = EbicsWireSuccess | EbicsWireFailure;

/** The runtime-injected live wire. Synchronous by contract (see design.md). */
export type EbicsWire = (req: EbicsWireRequest) => EbicsWireResult;

/**
 * The core keystore port with the facet the wire needs. Private RSA keys NEVER leave the keystore.
 * OD-2 (A36 D-A36.9): the keystore holds NO electronic-signature (A005) private key at all; it
 * self-signs the A005 certificate at generation and drops the private key before the first write.
 * The wire never asks for an ES signature, and the type says so: `sign` takes `authentication` only
 * (critic W9; `test/types/od2-sign.ts` holds it). A core keystore whose `sign` still accepts the older,
 * wider union satisfies this port unchanged; only a CALLER asking for an ES signature stops compiling.
 */
export interface EbicsKeystorePort {
  generate(params: { keyLength: number; subjectCommonName?: string | undefined }): { keyRef: string; hashes: EbicsKeyHashes };
  publicHashes(keyRef: string): EbicsKeyHashes | null;
  destroy(keyRef: string): void;

  sign?(req: {
    keyRef: string;
    purpose: 'authentication';
    data: Uint8Array;
    hash?: 'sha256';
  }): Uint8Array | null;

  decrypt?(req: {
    keyRef: string;
    purpose: 'encryption';
    ciphertext: Uint8Array;
    padding?: 'pkcs1' | 'oaep';
  }): Uint8Array | null;

  publicKeyMaterial?(req: { keyRef: string; purpose: EbicsKeyPurpose }):
    | { spkiDer: Uint8Array; modulus: Uint8Array; exponent: Uint8Array; x509Der?: Uint8Array }
    | null;
}

/** The signing-capable narrowing the wire actually requires. */
export type EbicsSigningKeystore = EbicsKeystorePort &
  Required<Pick<EbicsKeystorePort, 'sign' | 'decrypt' | 'publicKeyMaterial'>>;
