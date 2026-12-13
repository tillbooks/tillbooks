/**
 * The EBICS 3.0 (H005) live wire of TILL, download only (A36). It ships in this package since D266; it
 * was a separate module before, and it still stands alone: nothing here imports the core.
 *
 * The public surface is `createEbicsWire(opts) -> EbicsWire` plus `createEbicsTransport` (the HPB
 * parser the core composes into `fetchBankKeys`) and `WIRE_CONTRACT_VERSION`. The core loads this
 * module at run time through the seam in `src/api/host-runtime.ts` and never imports it statically.
 *
 * WHAT IT DOES (A36 D-A36.1 to D-A36.4, D-A36.11, D-A36.12):
 *  - HEV: which EBICS versions the host offers; H005 or `unsupported_ebics_version`.
 *  - INI, HIA: two SEPARATE unsecured legs carrying the self-signed X.509 certificates; each is
 *    confirmed only by 000000 at both levels, every other answer comes back raw (`bank_code`).
 *  - HPB: the bank's X002 and E002 keys, for the human review; the core pins them.
 *  - BTD: the one statement download, EOP / CH / ZIP / camt.053 version 08, three phases, every
 *    response parsed strictly and its AuthSignature verified against the PINNED X002 key before any
 *    value is used; the order data decrypted only with the verified transaction key, which must be
 *    exactly 16 bytes and must name TILL's own E002 key; transfer answers must echo the TransactionID
 *    and the SegmentNumber; the plaintext must inflate and pass the ZIP checks. The result is the
 *    container plus the bank's TransactionID, the receipt handle. NO receipt is sent here.
 *  - BTD-ACK: the receipt for a TransactionID this wire delivered, positive (0) once the core's commit
 *    is durable, negative (1) after a failed commit; its answer is verified and must echo the ID too.
 *  - No upload of any kind, no SPR, no PSR, no HAC: those are `unknown_order_type` and post nothing.
 *
 * Every failure of authentication is `untrusted_response`: nothing from the response is returned, no
 * receipt follows, and the raw bytes go to the untrusted-bytes folder when the host names one.
 * The wire never asks the keystore for an electronic-signature (A005) signature: OD-2 keeps no ES
 * private key anywhere, and nothing here needs one.
 */

import { createPublicKey, randomBytes, type KeyObject } from 'node:crypto';

import type {
  EbicsConnectionRef,
  EbicsKeyHashes,
  EbicsSigningKeystore,
  EbicsTransactionPhase,
  EbicsWire,
  EbicsWireFailure,
  EbicsWireRequest,
  EbicsWireResult,
} from './types/core-contract.js';
import type { HttpPort } from './transport/http-port.js';
import { createSyncHttpPort, type SyncHttpOptions } from './transport/sync-http.js';
import { EBICS_DOWNLOAD_POSTPROCESS_DONE, EBICS_DOWNLOAD_POSTPROCESS_SKIPPED, EBICS_OK } from './errors.js';
import {
  buildBtdInitRequest,
  buildNoPubKeyDigestsRequest,
  buildReceiptRequest,
  buildTransferRequest,
  buildUnsecuredRequest,
  serializeDocument,
  type EnvelopeIdentity,
  type XmlNode,
} from './protocol/envelope.js';
import { parseHevResponse, serializeHevRequest } from './protocol/hev.js';
import { signRequest, SHA256_DIGEST } from './protocol/authsig.js';
import {
  bankPubKeyDigestB64,
  buildHiaRequestOrderData,
  buildSignaturePubKeyOrderData,
  MAX_HPB_ORDER_DATA_BYTES,
  ownEncryptionDigestsB64,
  parseHpbOrderData,
  readHpbOrderData,
  subscriberCertificateDefect,
  type ParsedPublicKey,
  type RsaPublicMaterial,
} from './protocol/keys.js';
import { decodeSegments, packUnsecuredOrderData, unpackOrderData } from './protocol/orderdata.js';
import { readKeyManagementResponse, readSignedResponse, type EncryptionInfo, type ReadFailure, type SignedResponse } from './protocol/parse.js';
import { TransactionBook, isStatementBtf, isTransactionId, normaliseTransactionId } from './protocol/transaction.js';
import { checkZipContainer } from './protocol/zip.js';
import { untrustedFolder, type UntrustedKeeper } from './untrusted.js';

export type {
  EbicsBtf,
  EbicsConnectionRef,
  EbicsKeyHashes,
  EbicsReturnCodes,
  EbicsSigningKeystore,
  EbicsUntrustedDetail,
  EbicsWire,
  EbicsWireFailure,
  EbicsWireFailureReason,
  EbicsWireRequest,
  EbicsWireResult,
  EbicsWireSuccess,
} from './types/core-contract.js';
export type { HttpPort } from './transport/http-port.js';
export { STATEMENT_BTF } from './protocol/transaction.js';

/** The wire/core contract this build implements (see types/core-contract.ts). The host checks it. */
export const WIRE_CONTRACT_VERSION = 2;

export interface CreateEbicsWireOptions {
  /** The signing-capable keystore (from the core). Private keys stay inside it; see design.md s.3. */
  keystore: EbicsSigningKeystore;
  /**
   * The HTTP transport. When omitted, the wire uses the synchronous worker+Atomics HTTPS bridge
   * (`sync-http.ts`). Tests inject the in-process mock bank here instead (zero sockets).
   */
  http?: HttpPort;
  /**
   * TLS options for the DEFAULT sync bridge (ignored when `http` is injected). Only ever tightens the
   * floor or ADDS trust anchors; verification is never disabled (R10). An extra anchor (`ca`) exists
   * for the local mock bank only: a wire built with one refuses every host that is not a loopback
   * address (`extra_trust_anchor_refused`, A36 section 4.6).
   */
  tls?: SyncHttpOptions['tls'];
  /** Deterministic clock for reproducible timestamps in tests. */
  clock?: () => Date;
  /**
   * The untrusted-bytes folder (A36 section 4.2): where the raw bytes of the last 20 untrusted or
   * refused responses are kept, beside the keystore file. Omitted: nothing is kept.
   */
  untrustedDir?: string;
}

const ORDER_TYPES = new Set(['HEV', 'INI', 'HIA', 'HPB', 'BTD', 'BTD-ACK']);

/** Refuse a download of more segments than this (1 GiB of ciphertext at the 1 MiB segment cap). */
const MAX_SEGMENTS = 1024;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Internal control flow: a finished failure result. */
class Fail extends Error {
  readonly result: EbicsWireFailure;
  constructor(result: EbicsWireFailure) {
    super(result.reason);
    this.result = result;
  }
}

function connectionKey(connection: EbicsConnectionRef): string {
  return `${connection.hostId}|${connection.partnerId}|${connection.userIdEbics}`;
}

function identityOf(connection: EbicsConnectionRef): EnvelopeIdentity {
  return { hostId: connection.hostId, partnerId: connection.partnerId, userId: connection.userIdEbics };
}

/** One hash value in comparable form (lowercase, no whitespace or colons), as the core normalises it. */
function normHash(v: string | undefined | null): string {
  return typeof v === 'string' ? v.replace(/[\s:]/g, '').toLowerCase() : '';
}

/** The bank keys the wire learned from HPB, per connection. */
interface BankKeys {
  auth: ParsedPublicKey;
  enc: ParsedPublicKey;
}

/**
 * Do the bank keys hash to the core's pin? The SPKI fingerprints must equal, and so must every
 * certificate hash and classic key hash the pin holds (a value the keys cannot produce fails).
 */
function matchesPin(bank: BankKeys, pin: EbicsKeyHashes): boolean {
  if (normHash(pin.authentication) !== bank.auth.fingerprintHex) return false;
  if (normHash(pin.encryption) !== bank.enc.fingerprintHex) return false;
  const keys = { authentication: bank.auth, encryption: bank.enc } as const;
  for (const purpose of ['authentication', 'encryption'] as const) {
    const cert = normHash(pin.certificateHashes?.[purpose]);
    if (cert !== '' && cert !== (keys[purpose].certificateHashHex ?? '')) return false;
    const key = normHash(pin.keyHashes?.[purpose]);
    if (key !== '' && key !== keys[purpose].keyHashHex) return false;
  }
  return true;
}

export function createEbicsWire(opts: CreateEbicsWireOptions): EbicsWire {
  if (opts.keystore === undefined) throw new Error('createEbicsWire: a signing-capable keystore is required');
  const keystore = opts.keystore;
  const http: HttpPort = opts.http ?? createSyncHttpPort(opts.tls !== undefined ? { tls: opts.tls } : {});
  const extraAnchor = opts.http === undefined && (opts.tls?.ca?.length ?? 0) > 0;
  const clock = opts.clock ?? (() => new Date());
  const keeper: UntrustedKeeper | null = opts.untrustedDir === undefined ? null : untrustedFolder(opts.untrustedDir, { clock });
  const bankKeys = new Map<string, BankKeys>();
  const book = new TransactionBook();

  function timestamp(): string {
    return clock().toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  function nonce(): string {
    return randomBytes(16).toString('hex').toUpperCase();
  }

  function material(connection: EbicsConnectionRef, purpose: 'electronicSignature' | 'authentication' | 'encryption'): RsaPublicMaterial {
    const m = keystore.publicKeyMaterial({ keyRef: connection.keyRef, purpose });
    if (m === null) throw new Fail({ ok: false, reason: 'keystore_unavailable' });
    return m;
  }

  /** Sign an authenticated request with the connection's X002 key (never the ES key, OD-2). */
  function signed(connection: EbicsConnectionRef, root: XmlNode): Uint8Array {
    const x002 = material(connection, 'authentication');
    const verifyKey = createPublicKey({ key: Buffer.from(x002.spkiDer), format: 'der', type: 'spki' });
    const result = signRequest({
      root,
      sign: (data) => keystore.sign({ keyRef: connection.keyRef, purpose: 'authentication', data }),
      verifyKey,
    });
    if (result === null) throw new Fail({ ok: false, reason: 'keystore_unavailable' });
    return result.bytes;
  }

  function post(connection: EbicsConnectionRef, requestBytes: Uint8Array): Uint8Array {
    try {
      return http.post(connection.hostUrl, requestBytes, { 'Content-Type': 'text/xml; charset=UTF-8' });
    } catch (err) {
      throw new Fail({ ok: false, reason: 'transport_error', detail: err instanceof Error ? err.message : String(err) });
    }
  }

  /** A refused authenticated response: keep its raw bytes, return nothing from it. */
  function untrusted(orderType: string, phase: EbicsTransactionPhase, detail: string, bytes: Uint8Array): Fail {
    keeper?.keep({ orderType, phase, detail, bytes });
    return new Fail({ ok: false, reason: 'untrusted_response', phase, detail });
  }

  /**
   * An answer the wire refused as a `protocol_error` (not XML, a shape the strict reader will not read,
   * content it cannot use): keep its raw bytes in the same folder (critic W4), so a refusal at the test
   * platform (R1a), where a strict-reader mismatch with ZKB would show first, leaves evidence. The
   * unsigned-by-design answers (HEV, INI, HIA, HPB) carry the phase label `Unsigned`.
   */
  function refused(orderType: string, phase: string, label: string, bytes: Uint8Array, failure: EbicsWireFailure): EbicsWireFailure {
    keeper?.keep({ orderType, phase, detail: label, bytes });
    return failure;
  }

  function fromRead(failure: ReadFailure, orderType: string, phase: EbicsTransactionPhase, bytes: Uint8Array): Fail {
    if (failure.reason === 'untrusted_response') return untrusted(orderType, phase, failure.detail, bytes);
    return new Fail(refused(orderType, phase, failure.detail, bytes, { ok: false, reason: 'protocol_error', phase, detail: `${failure.detail}: ${failure.message}` }));
  }

  function preflight(connection: EbicsConnectionRef): void {
    let url: URL;
    try {
      url = new URL(connection.hostUrl);
    } catch {
      throw new Fail({ ok: false, reason: 'invalid_request', detail: 'hostUrl is not a URL' });
    }
    if (url.protocol !== 'https:') throw new Fail({ ok: false, reason: 'invalid_request', detail: 'hostUrl is not https' });
    if (extraAnchor && !LOOPBACK_HOSTS.has(url.hostname)) {
      throw new Fail({ ok: false, reason: 'extra_trust_anchor_refused', detail: 'a wire with an extra TLS anchor talks to loopback only' });
    }
  }

  /**
   * Decrypt E002 order data: only with the transaction key from a verified DataEncryptionInfo that
   * names OUR E002 key; the recovered key must be exactly 16 bytes (PKCS#1 v1.5 implicit rejection
   * returns random bytes without an error on OpenSSL 3.2+), and the plaintext must unpad and inflate.
   */
  function decryptOrderData(
    connection: EbicsConnectionRef,
    info: EncryptionInfo,
    cipher: Buffer,
    onFailure: (detail: 'not_for_this_subscriber' | 'transaction_key_invalid' | 'order_data_integrity') => Fail,
    maxInflated?: number,
  ): Buffer {
    if (info.digestVersion !== 'E002' || info.digestAlgorithm !== SHA256_DIGEST) throw onFailure('not_for_this_subscriber');
    if (!ownEncryptionDigestsB64(material(connection, 'encryption')).includes(info.digestB64)) throw onFailure('not_for_this_subscriber');
    let transactionKey: Uint8Array | null;
    try {
      transactionKey = keystore.decrypt({
        keyRef: connection.keyRef,
        purpose: 'encryption',
        ciphertext: Buffer.from(info.transactionKeyB64, 'base64'),
        padding: 'pkcs1',
      });
    } catch {
      // A ciphertext the RSA layer rejects outright (e.g. longer than the modulus) came from the
      // response: it is a refused transaction key, not a keystore fault.
      throw onFailure('transaction_key_invalid');
    }
    if (transactionKey === null) throw new Fail({ ok: false, reason: 'keystore_unavailable' });
    if (transactionKey.length !== 16) throw onFailure('transaction_key_invalid');
    try {
      return unpackOrderData(cipher, transactionKey, maxInflated);
    } catch {
      throw onFailure('order_data_integrity');
    }
  }

  /* ---------------------------------------------------------------- HEV, INI, HIA */

  function sendHev(connection: EbicsConnectionRef): EbicsWireResult {
    const bytes = post(connection, serializeHevRequest(connection.hostId));
    const parsed = parseHevResponse(bytes);
    if (parsed === null) return refused('HEV', 'Unsigned', 'unreadable_hev_response', bytes, { ok: false, reason: 'protocol_error', detail: 'unreadable HEV response' });
    if (parsed.returnCode !== EBICS_OK) return { ok: false, reason: 'bank_code', codes: { technical: parsed.returnCode, business: null } };
    if (parsed.versions.includes('H005')) return { ok: true, responseBase64: '' };
    return { ok: false, reason: 'unsupported_ebics_version', detail: parsed.versions.length > 0 ? parsed.versions.join(',') : 'none' };
  }

  /** One unsecured key-management leg. Confirmed only by 000000 at BOTH levels; anything else is raw. */
  function keyManagementLeg(connection: EbicsConnectionRef, orderType: 'INI' | 'HIA', requestBytes: Uint8Array): EbicsWireResult {
    const bytes = post(connection, requestBytes);
    const res = readKeyManagementResponse(bytes);
    if (!res.ok) return refused(orderType, 'Unsigned', res.detail, bytes, { ok: false, reason: 'protocol_error', detail: `${res.detail}: ${res.message}` });
    const codes = res.value.codes;
    if (codes.technical === EBICS_OK && codes.business === EBICS_OK) return { ok: true, responseBase64: '', codes };
    return { ok: false, reason: 'bank_code', codes };
  }

  /**
   * Our certificate for `purpose`, checked before it travels (critic W8): absent is
   * `certificate_missing` with the purpose as detail; present but unfit (see
   * `subscriberCertificateDefect`) is `certificate_missing` with the purpose and why. Nothing is posted.
   */
  function certificateRefusal(purpose: 'electronicSignature' | 'authentication' | 'encryption', m: RsaPublicMaterial): EbicsWireFailure | null {
    if (m.x509Der === undefined) return { ok: false, reason: 'certificate_missing', detail: purpose };
    const defect = subscriberCertificateDefect(m, purpose, clock());
    return defect === null ? null : { ok: false, reason: 'certificate_missing', detail: `${purpose}: ${defect}` };
  }

  function sendIni(connection: EbicsConnectionRef): EbicsWireResult {
    const es = material(connection, 'electronicSignature');
    const refusal = certificateRefusal('electronicSignature', es);
    if (refusal !== null) return refusal;
    const orderData = buildSignaturePubKeyOrderData({ material: es, partnerId: connection.partnerId, userId: connection.userIdEbics });
    return keyManagementLeg(
      connection,
      'INI',
      serializeDocument(
        buildUnsecuredRequest({
          identity: identityOf(connection),
          adminOrderType: 'INI',
          orderDataB64: packUnsecuredOrderData(Buffer.from(orderData, 'utf8')),
        }),
      ),
    );
  }

  function sendHia(connection: EbicsConnectionRef): EbicsWireResult {
    const authentication = material(connection, 'authentication');
    const encryption = material(connection, 'encryption');
    const refusal = certificateRefusal('authentication', authentication) ?? certificateRefusal('encryption', encryption);
    if (refusal !== null) return refusal;
    const orderData = buildHiaRequestOrderData({ authentication, encryption, partnerId: connection.partnerId, userId: connection.userIdEbics });
    return keyManagementLeg(
      connection,
      'HIA',
      serializeDocument(
        buildUnsecuredRequest({
          identity: identityOf(connection),
          adminOrderType: 'HIA',
          orderDataB64: packUnsecuredOrderData(Buffer.from(orderData, 'utf8')),
        }),
      ),
    );
  }

  /* ---------------------------------------------------------------- HPB and the pin gate */

  /**
   * HPB: authenticated request, unsigned-by-design answer (a key-management response). The bank keys
   * are decrypted with our E002 key, parsed strictly and cached; they are TRUSTED only once the core
   * pinned them after the human review, and every later use goes through `pinnedBankKeys`.
   */
  function sendHpb(connection: EbicsConnectionRef): EbicsWireResult {
    const bytes = post(
      connection,
      signed(connection, buildNoPubKeyDigestsRequest({ identity: identityOf(connection), nonce: nonce(), timestamp: timestamp() })),
    );
    const res = readKeyManagementResponse(bytes);
    if (!res.ok) return refused('HPB', 'Unsigned', res.detail, bytes, { ok: false, reason: 'protocol_error', detail: `${res.detail}: ${res.message}` });
    const { codes, dataTransfer } = res.value;
    if (codes.technical !== EBICS_OK || codes.business !== EBICS_OK) return { ok: false, reason: 'bank_code', codes };
    if (dataTransfer === null || dataTransfer.encryptionInfo === null) {
      return refused('HPB', 'Unsigned', 'no_order_data', bytes, { ok: false, reason: 'protocol_error', detail: 'an HPB answer without order data' });
    }
    const orderData = decryptOrderData(
      connection,
      dataTransfer.encryptionInfo,
      Buffer.from(dataTransfer.orderDataB64, 'base64'),
      (detail) => new Fail(refused('HPB', 'Unsigned', detail, bytes, { ok: false, reason: 'protocol_error', detail })),
      MAX_HPB_ORDER_DATA_BYTES,
    );
    // The raw answer is encrypted to our E002 key; the decrypted order data holds only the bank's
    // PUBLIC keys, so it is kept beside it, which is what a diagnosis of a refused HPB needs.
    const refusedOrderData = (label: string, detail: string): EbicsWireFailure => {
      keeper?.keep({ orderType: 'HPB', phase: 'OrderData', detail: label, bytes: orderData });
      return refused('HPB', 'Unsigned', label, bytes, { ok: false, reason: 'protocol_error', detail });
    };
    const read = readHpbOrderData(orderData);
    if (!read.ok) return refusedOrderData('unreadable_hpb_order_data', `unreadable_hpb_order_data: ${read.message}`);
    const parsed = read.value;
    if (parsed.hostId !== connection.hostId) return refusedOrderData('another_host', 'HPB names another host');
    bankKeys.set(connectionKey(connection), { auth: parsed.authentication, enc: parsed.encryption });
    return { ok: true, responseBase64: orderData.toString('base64') };
  }

  /**
   * THE PIN GATE (A36 section 4.2; h005 decision D-13). Every authenticated order resolves the bank
   * keys here: without a pin on the connection ref, refused; keys cached from HPB that hash to the
   * pin, used; otherwise (a restart, or cached keys that do not match) one fresh HPB, whose keys are
   * used ONLY if they hash to the pin. The pinned X002 key is the one every response is verified with.
   */
  function pinnedBankKeys(connection: EbicsConnectionRef): BankKeys {
    const pin = connection.bankKeyHashes;
    if (pin === undefined || pin === null) throw new Fail({ ok: false, reason: 'bank_keys_unverified', detail: 'no pinned bank keys on the connection' });
    const cached = bankKeys.get(connectionKey(connection));
    if (cached !== undefined && matchesPin(cached, pin)) return cached;
    const hpb = sendHpb(connection);
    if (!hpb.ok) throw new Fail(hpb);
    const fresh = bankKeys.get(connectionKey(connection));
    if (fresh === undefined || !matchesPin(fresh, pin)) {
      throw new Fail({ ok: false, reason: 'bank_keys_unverified', detail: 'the bank keys do not hash to the pin' });
    }
    return fresh;
  }

  /* ---------------------------------------------------------------- BTD */

  function readSigned(orderType: string, phase: EbicsTransactionPhase, bytes: Uint8Array, x002: KeyObject): SignedResponse {
    const res = readSignedResponse(bytes, x002);
    if (!res.ok) throw fromRead(res, orderType, phase, bytes);
    if (res.value.phase !== phase) throw untrusted(orderType, phase, 'not_for_this_transaction', bytes);
    return res.value;
  }

  /**
   * BTD, initialisation and transfer (A36 section 4.3 step 2). Returns the verified ZIP container and
   * the bank's TransactionID; the receipt waits for BTD-ACK (persist, process, then receipt).
   */
  function sendBtd(connection: EbicsConnectionRef, req: EbicsWireRequest): EbicsWireResult {
    if (!isStatementBtf(req.btf)) return { ok: false, reason: 'btf_refused', detail: 'only EOP / CH / ZIP / camt.053 version 08' };
    const conn = connectionKey(connection);
    const bank = pinnedBankKeys(connection);
    const x002 = bank.auth.publicKey;

    const initBytes = post(
      connection,
      signed(
        connection,
        buildBtdInitRequest({
          identity: identityOf(connection),
          nonce: nonce(),
          timestamp: timestamp(),
          bankAuthDigestB64: bankPubKeyDigestB64(bank.auth),
          bankEncDigestB64: bankPubKeyDigestB64(bank.enc),
        }),
      ),
    );
    const init = readSigned('BTD', 'Initialisation', initBytes, x002);
    // Every TransactionID a verified initialisation carries is recorded, whatever its code: the bank
    // assigns each one once, so only a replay can repeat one.
    if (init.transactionId !== null && !book.recordInitialisation(conn, init.transactionId)) {
      throw untrusted('BTD', 'Initialisation', 'replayed_transaction', initBytes);
    }
    if (init.codes.technical !== EBICS_OK || init.codes.business !== EBICS_OK) {
      return { ok: false, reason: 'bank_code', codes: init.codes, phase: 'Initialisation' };
    }
    const transactionId = init.transactionId;
    const numSegments = init.numSegments;
    const unusableInit = (label: string, detail: string): EbicsWireFailure =>
      refused('BTD', 'Initialisation', label, initBytes, { ok: false, reason: 'protocol_error', phase: 'Initialisation', detail });
    if (transactionId === null || numSegments === null || init.segment === null || init.segment.number !== 1) {
      return unusableInit('unusable_content', 'a 000000 initialisation without TransactionID, NumSegments or SegmentNumber 1');
    }
    if (numSegments > MAX_SEGMENTS) return unusableInit('unusable_content', 'too many segments');
    if (init.segment.last !== (numSegments === 1)) return unusableInit('unusable_content', 'lastSegment contradicts NumSegments');
    if (init.dataTransfer === null || init.dataTransfer.encryptionInfo === null) {
      // The encryption digest is mandatory: without it nothing says the data is for this subscriber.
      throw untrusted('BTD', 'Initialisation', 'not_for_this_subscriber', initBytes);
    }
    const encryptionInfo = init.dataTransfer.encryptionInfo;
    if (encryptionInfo.digestVersion !== 'E002' || encryptionInfo.digestAlgorithm !== SHA256_DIGEST) {
      throw untrusted('BTD', 'Initialisation', 'not_for_this_subscriber', initBytes);
    }
    if (!ownEncryptionDigestsB64(material(connection, 'encryption')).includes(encryptionInfo.digestB64)) {
      throw untrusted('BTD', 'Initialisation', 'not_for_this_subscriber', initBytes);
    }

    const segments: Array<string | undefined> = new Array<string | undefined>(numSegments).fill(undefined);
    segments[0] = init.dataTransfer.orderDataB64;
    const rawResponses: Uint8Array[] = [initBytes];
    for (let n = 2; n <= numSegments; n += 1) {
      const transferBytes = post(
        connection,
        signed(connection, buildTransferRequest({ hostId: connection.hostId, transactionId, segmentNumber: n, lastSegment: n === numSegments })),
      );
      rawResponses.push(transferBytes);
      const transfer = readSigned('BTD', 'Transfer', transferBytes, x002);
      if (transfer.codes.technical !== EBICS_OK || transfer.codes.business !== EBICS_OK) {
        return { ok: false, reason: 'bank_code', codes: transfer.codes, phase: 'Transfer' };
      }
      // The signed header must echo this transaction and this segment (A36 D-A36.4).
      if (
        transfer.transactionId === null ||
        normaliseTransactionId(transfer.transactionId) !== normaliseTransactionId(transactionId) ||
        transfer.segment === null ||
        transfer.segment.number !== n
      ) {
        throw untrusted('BTD', 'Transfer', 'not_for_this_transaction', transferBytes);
      }
      if (transfer.segment.last !== (n === numSegments)) {
        return refused('BTD', 'Transfer', 'unusable_content', transferBytes, { ok: false, reason: 'protocol_error', phase: 'Transfer', detail: 'lastSegment contradicts NumSegments' });
      }
      // A transfer carries order data only: a DataEncryptionInfo here would be a second key.
      if (transfer.dataTransfer === null || transfer.dataTransfer.encryptionInfo !== null) {
        throw untrusted('BTD', 'Transfer', 'structure_refused', transferBytes);
      }
      segments[n - 1] = transfer.dataTransfer.orderDataB64;
    }

    const integrityFailure = (detail: 'not_for_this_subscriber' | 'transaction_key_invalid' | 'order_data_integrity'): Fail =>
      untrusted('BTD', 'Initialisation', detail, Buffer.concat(rawResponses.map((b) => Buffer.from(b))));
    let cipher: Buffer;
    try {
      cipher = decodeSegments(segments, numSegments);
    } catch {
      throw integrityFailure('order_data_integrity');
    }
    const container = decryptOrderData(connection, encryptionInfo, cipher, integrityFailure);
    const zip = checkZipContainer(container);
    if (!zip.ok) throw integrityFailure('order_data_integrity');

    book.markDelivered(conn, transactionId);
    return { ok: true, responseBase64: container.toString('base64'), transactionId, codes: init.codes };
  }

  /* ---------------------------------------------------------------- BTD-ACK (the receipt) */

  /**
   * The receipt (A36 section 4.3 step 5): only for a TransactionID this wire delivered, only on the
   * core's explicit call, positive (0) after a durable commit, negative (1) after a failed one. The
   * answer is verified and must echo the TransactionID; any verified answer closes the transaction,
   * while a transport failure or an untrusted answer keeps it, so a retry of the same call is safe.
   */
  function sendReceipt(connection: EbicsConnectionRef, req: EbicsWireRequest): EbicsWireResult {
    const requested = req.transactionId;
    if (typeof requested !== 'string' || !isTransactionId(requested)) {
      return { ok: false, reason: 'invalid_request', detail: 'BTD-ACK needs the TransactionID a BTD returned' };
    }
    if (req.receiptCode !== 0 && req.receiptCode !== 1) {
      return { ok: false, reason: 'invalid_request', detail: 'BTD-ACK needs receiptCode 0 (positive) or 1 (negative)' };
    }
    const conn = connectionKey(connection);
    const transactionId = book.deliveredAs(conn, requested);
    if (transactionId === null) return { ok: false, reason: 'unknown_transaction', detail: 'no delivered transaction with this ID' };
    const x002 = pinnedBankKeys(connection).auth.publicKey;
    const bytes = post(
      connection,
      signed(connection, buildReceiptRequest({ hostId: connection.hostId, transactionId, receiptCode: req.receiptCode })),
    );
    const receipt = readSigned('BTD-ACK', 'Receipt', bytes, x002);
    if (receipt.transactionId === null || normaliseTransactionId(receipt.transactionId) !== normaliseTransactionId(transactionId)) {
      throw untrusted('BTD-ACK', 'Receipt', 'not_for_this_transaction', bytes);
    }
    book.close(conn, transactionId);
    const expected = req.receiptCode === 0 ? EBICS_DOWNLOAD_POSTPROCESS_DONE : EBICS_DOWNLOAD_POSTPROCESS_SKIPPED;
    if (receipt.codes.technical === expected && receipt.codes.business === EBICS_OK) {
      return { ok: true, responseBase64: '', transactionId, codes: receipt.codes };
    }
    return { ok: false, reason: 'bank_code', codes: receipt.codes, phase: 'Receipt' };
  }

  return (req) => {
    try {
      if (!ORDER_TYPES.has(req.orderType)) return { ok: false, reason: 'unknown_order_type' };
      preflight(req.connection);
      switch (req.orderType) {
        case 'HEV':
          return sendHev(req.connection);
        case 'INI':
          return sendIni(req.connection);
        case 'HIA':
          return sendHia(req.connection);
        case 'HPB':
          return sendHpb(req.connection);
        case 'BTD':
          return sendBtd(req.connection, req);
        case 'BTD-ACK':
          return sendReceipt(req.connection, req);
        default:
          return { ok: false, reason: 'unknown_order_type' };
      }
    } catch (err) {
      if (err instanceof Fail) return err.result;
      return { ok: false, reason: 'internal_error', detail: err instanceof Error ? err.message : String(err) };
    }
  };
}

/* --------------------------------------------------------------- transport */

/**
 * The hashes fetchBankKeys delivers: banks publish X002 + E002 (no A005 comes back on HPB).
 * `authentication`/`encryption` are the SPKI fingerprints (the core's primary pin); `keyHashes` the
 * classic EBICS key hashes; `certificateHashes` the SHA-256 over each certificate DER when the bank
 * sent certificates (what ZKB prints on its "H005 mit Zertifikat" row, the value the owner compares).
 */
export interface BankKeyHashes {
  authentication: string;
  encryption: string;
  keyHashes: { authentication: string; encryption: string };
  certificateHashes?: { authentication?: string; encryption?: string };
}

export type FetchBankKeysResult = { ok: true; bankKeyHashes: BankKeyHashes } | EbicsWireFailure;

export interface EbicsTransportOptions {
  wire: EbicsWire;
  /** Accepted for signature parity with the design (4.2 option a); parsing itself is pure. */
  keystore?: EbicsSigningKeystore;
}

/**
 * The composed transport (design 4.2 option a): the core's `fetchBankKeys` needs PARSED hashes, but the
 * raw wire returns base64 order data. This parses the HPB order data into `{ bankKeyHashes }`. The core
 * decides trust (the reviewed pin); this only reports what the bank sent.
 */
export function createEbicsTransport(opts: EbicsTransportOptions): {
  wire: EbicsWire;
  fetchBankKeys(req: { connection: EbicsConnectionRef }): FetchBankKeysResult;
} {
  const wire = opts.wire;
  return {
    wire,
    fetchBankKeys({ connection }) {
      const res = wire({ connection, orderType: 'HPB' });
      if (!res.ok) return res;
      const parsed = parseHpbOrderData(Buffer.from(res.responseBase64, 'base64'));
      if (parsed === null) return { ok: false, reason: 'protocol_error', detail: 'unreadable_hpb_order_data' };
      const bankKeyHashes: BankKeyHashes = {
        authentication: parsed.authentication.fingerprintHex,
        encryption: parsed.encryption.fingerprintHex,
        keyHashes: { authentication: parsed.authentication.keyHashHex, encryption: parsed.encryption.keyHashHex },
      };
      const certificateHashes: { authentication?: string; encryption?: string } = {};
      if (parsed.authentication.certificateHashHex !== null) certificateHashes.authentication = parsed.authentication.certificateHashHex;
      if (parsed.encryption.certificateHashHex !== null) certificateHashes.encryption = parsed.encryption.certificateHashHex;
      if (Object.keys(certificateHashes).length > 0) bankKeyHashes.certificateHashes = certificateHashes;
      return { ok: true, bankKeyHashes };
    },
  };
}
