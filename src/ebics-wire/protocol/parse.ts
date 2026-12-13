/**
 * parse.ts: the strict, positional EBICS response readers (A36 D-A36.4; design rev 13 section 1.1).
 *
 * Every response is read with the tokenizer of xml.ts, then walked against its schema content model
 * (ebics_response_H005.xsd, ebics_keymgmt_response_H005.xsd): each element must sit at its schema
 * position, a second occurrence where the schema allows one is refused, and every `any ##other`
 * extension slot is refused. The `authenticate` marker is admitted only where the schema puts it
 * (`header`, `DataEncryptionInfo`, the body `ReturnCode`, `TimestampBankParameter`) and only with the
 * literal value `true`, because the XPointer compares the string: a schema-valid `authenticate="1"`
 * would silently drop an element from the signed set.
 *
 * TWO READERS, TWO TRUST LEVELS.
 *  - `readSignedResponse` (the download phases): the tree is shaped, then its AuthSignature is verified
 *    against the PINNED bank X002 key (authsig.ts), and only then are values extracted, from the same
 *    tree, at their signed positions: the technical code from `header/mutable/ReturnCode`, the business
 *    code from `body/ReturnCode`, TransactionID and NumSegments from `header/static`, SegmentNumber and
 *    TransactionPhase from `header/mutable`, the transaction key and its digest from
 *    `body/DataTransfer/DataEncryptionInfo`. The one unsigned value, `OrderData`, is returned only as
 *    ciphertext: the caller decrypts it only with the key from the verified DataEncryptionInfo.
 *    A structural refusal or a failed signature is `untrusted_response`.
 *  - `readKeyManagementResponse` (INI, HIA, HPB): these answers are unsigned by design; the same strict
 *    shape applies, but a refusal is a `protocol_error`, since nothing in them is trusted anyway (HPB's
 *    content is trusted only through the human review of the pin).
 * A document that is not XML at all is always `protocol_error` (`not_well_formed`); a verified
 * response whose values are unusable (a malformed code, a missing mandatory value) is `protocol_error`.
 */

import type { KeyObject } from 'node:crypto';

import { isReturnCode } from '../errors.js';
import { verifyAuthSignature } from './authsig.js';
import {
  NS,
  XmlRefusal,
  attributeValue,
  collapseToken,
  elementChildren,
  isElement,
  onlyAttributes,
  parseXmlDocument,
  simpleText,
  stripXmlWhitespace,
  type XmlElement,
} from './xml.js';
import { isTransactionId } from './transaction.js';

export type ReadFailure = { ok: false; reason: 'protocol_error' | 'untrusted_response'; detail: string; message: string };
export type ReadResult<T> = { ok: true; value: T } | ReadFailure;

export interface ReturnCodes {
  technical: string;
  business: string;
}

export interface EncryptionInfo {
  /** EncryptionPubKeyDigest, base64 (whitespace removed). */
  digestB64: string;
  digestVersion: string;
  digestAlgorithm: string;
  /** The RSA-encrypted transaction key, base64 (whitespace removed). */
  transactionKeyB64: string;
}

export interface DataTransferValues {
  encryptionInfo: EncryptionInfo | null;
  /** The order data CIPHERTEXT, base64 (whitespace removed). Unsigned: decrypt only with the verified key. */
  orderDataB64: string;
}

export interface KeyManagementResponse {
  codes: ReturnCodes;
  reportText: string;
  dataTransfer: DataTransferValues | null;
}

export type TransactionPhase = 'Initialisation' | 'Transfer' | 'Receipt';

export interface SignedResponse {
  phase: TransactionPhase;
  codes: ReturnCodes;
  reportText: string;
  transactionId: string | null;
  numSegments: number | null;
  segment: { number: number; last: boolean } | null;
  dataTransfer: DataTransferValues | null;
}

const RESPONSE_NAMESPACES: ReadonlySet<string> = new Set([NS.EBICS, NS.DS, NS.XSI]);
const E = NS.EBICS;

/** A verified (or unsigned-by-design) response whose content cannot be used. */
class Unusable extends Error {}

function refused(message: string): XmlRefusal {
  return new XmlRefusal('structure_refused', message);
}

type Slot = readonly [local: string, min: 0 | 1, max: number];

/** Match the EBICS-namespace element children of `parent` against a sequence content model. */
function sequence(parent: XmlElement, slots: ReadonlyArray<Slot>): Map<string, XmlElement[]> {
  const kids = elementChildren(parent);
  const out = new Map<string, XmlElement[]>();
  let k = 0;
  for (const [local, min, max] of slots) {
    const found: XmlElement[] = [];
    while (k < kids.length && found.length < max && isElement(kids[k], E, local)) {
      found.push(kids[k] as XmlElement);
      k += 1;
    }
    if (found.length < min) throw refused(`<${parent.name}>: <${local}> missing or out of its schema position`);
    out.set(local, found);
  }
  if (k < kids.length) throw refused(`<${parent.name}>: unexpected <${(kids[k] as XmlElement).name}>`);
  return out;
}

function one(map: Map<string, XmlElement[]>, local: string): XmlElement {
  const el = map.get(local)?.[0];
  if (el === undefined) throw new Error(`parse: ${local} expected`); // unreachable after sequence()
  return el;
}

function optional(map: Map<string, XmlElement[]>, local: string): XmlElement | undefined {
  return map.get(local)?.[0];
}

/** The `authenticate` marker, required here, and exactly the string `true`. */
function marked(el: XmlElement, others: ReadonlyArray<readonly [string, string]> = []): void {
  onlyAttributes(el, [['', 'authenticate'], ...others]);
  if (attributeValue(el, 'authenticate') !== 'true') throw refused(`<${el.name}> must carry authenticate="true"`);
}

/** A leaf with simple content and no attributes (or only `allowed`). */
function leaf(el: XmlElement, allowed: ReadonlyArray<readonly [string, string]> = []): XmlElement {
  onlyAttributes(el, allowed);
  simpleText(el);
  return el;
}

function rootAttributes(root: XmlElement): void {
  onlyAttributes(root, [['', 'Version'], ['', 'Revision'], [NS.XSI, 'schemaLocation']]);
  if (attributeValue(root, 'Version') !== 'H005') throw refused('the response is not H005');
}

interface DataTransferShape {
  encryptionInfo: { digest: XmlElement; transactionKey: XmlElement } | null;
  orderData: XmlElement;
}

function shapeDataTransfer(dataTransfer: XmlElement, encryptionInfoRequired: boolean): DataTransferShape {
  onlyAttributes(dataTransfer, []);
  const s = sequence(dataTransfer, [
    ['DataEncryptionInfo', encryptionInfoRequired ? 1 : 0, 1],
    ['OrderData', 1, 1],
  ]);
  const dei = optional(s, 'DataEncryptionInfo');
  let encryptionInfo: DataTransferShape['encryptionInfo'] = null;
  if (dei !== undefined) {
    marked(dei);
    const d = sequence(dei, [
      ['EncryptionPubKeyDigest', 1, 1],
      ['TransactionKey', 1, 1],
    ]);
    encryptionInfo = {
      digest: leaf(one(d, 'EncryptionPubKeyDigest'), [['', 'Version'], ['', 'Algorithm']]),
      transactionKey: leaf(one(d, 'TransactionKey')),
    };
  }
  return { encryptionInfo, orderData: leaf(one(s, 'OrderData')) };
}

function readCode(el: XmlElement): string {
  const code = collapseToken(simpleText(el));
  if (!isReturnCode(code)) throw new Unusable(`<${el.name}> is not a six-digit return code`);
  return code;
}

function readBase64Text(el: XmlElement): string {
  const s = stripXmlWhitespace(simpleText(el));
  if (s.length === 0 || s.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new Unusable(`<${el.name}> is not base64`);
  return s;
}

function readPositiveInteger(el: XmlElement): number {
  const s = collapseToken(simpleText(el));
  if (!/^[1-9][0-9]{0,9}$/.test(s)) throw new Unusable(`<${el.name}> is not a positive integer`);
  return Number(s);
}

function readDataTransfer(shape: DataTransferShape): DataTransferValues {
  let encryptionInfo: EncryptionInfo | null = null;
  if (shape.encryptionInfo !== null) {
    const digest = shape.encryptionInfo.digest;
    encryptionInfo = {
      digestB64: readBase64Text(digest),
      digestVersion: attributeValue(digest, 'Version') ?? '',
      digestAlgorithm: attributeValue(digest, 'Algorithm') ?? '',
      transactionKeyB64: readBase64Text(shape.encryptionInfo.transactionKey),
    };
  }
  return { encryptionInfo, orderDataB64: readBase64Text(shape.orderData) };
}

function parseStrict(bytes: Uint8Array): XmlElement {
  return parseXmlDocument(bytes, { namespaces: RESPONSE_NAMESPACES });
}

/* ------------------------------------------------------------ key management */

/** INI, HIA, HPB answers (`ebicsKeyManagementResponse`): unsigned by design, read strictly. */
export function readKeyManagementResponse(bytes: Uint8Array): ReadResult<KeyManagementResponse> {
  try {
    const root = parseStrict(bytes);
    const rootName = root.name;
    if (!isElement(root, E, 'ebicsKeyManagementResponse')) throw refused(`<${rootName}> is not an ebicsKeyManagementResponse`);
    rootAttributes(root);
    const top = sequence(root, [
      ['header', 1, 1],
      ['body', 1, 1],
    ]);
    const header = one(top, 'header');
    marked(header);
    const h = sequence(header, [
      ['static', 1, 1],
      ['mutable', 1, 1],
    ]);
    const stat = one(h, 'static');
    onlyAttributes(stat, []);
    sequence(stat, []);
    const mutable = one(h, 'mutable');
    onlyAttributes(mutable, []);
    const m = sequence(mutable, [
      ['OrderID', 0, 1],
      ['ReturnCode', 1, 1],
      ['ReportText', 1, 1],
    ]);
    const orderId = optional(m, 'OrderID');
    if (orderId !== undefined) leaf(orderId);
    const body = one(top, 'body');
    onlyAttributes(body, []);
    const b = sequence(body, [
      ['DataTransfer', 0, 1],
      ['ReturnCode', 1, 1],
      ['TimestampBankParameter', 0, 1],
    ]);
    const dataTransferEl = optional(b, 'DataTransfer');
    const dataTransfer = dataTransferEl === undefined ? null : shapeDataTransfer(dataTransferEl, true);
    const businessCode = one(b, 'ReturnCode');
    marked(businessCode);
    const timestamp = optional(b, 'TimestampBankParameter');
    if (timestamp !== undefined) marked(timestamp);

    return {
      ok: true,
      value: {
        codes: { technical: readCode(leaf(one(m, 'ReturnCode'))), business: readCode(businessCode) },
        reportText: simpleText(leaf(one(m, 'ReportText'))),
        dataTransfer: dataTransfer === null ? null : readDataTransfer(dataTransfer),
      },
    };
  } catch (err) {
    return failure(err, 'protocol_error');
  }
}

/* ------------------------------------------------------------ signed (download) responses */

interface SignedShape {
  authSignature: XmlElement | undefined;
  transactionId: XmlElement | undefined;
  numSegments: XmlElement | undefined;
  phase: XmlElement;
  segment: XmlElement | undefined;
  technical: XmlElement;
  reportText: XmlElement;
  business: XmlElement;
  dataTransfer: DataTransferShape | null;
}

function shapeSignedResponse(root: XmlElement): SignedShape {
  const rootName = root.name;
  if (!isElement(root, E, 'ebicsResponse')) throw refused(`<${rootName}> is not an ebicsResponse`);
  rootAttributes(root);
  const top = sequence(root, [
    ['header', 1, 1],
    ['AuthSignature', 0, 1],
    ['body', 1, 1],
  ]);
  const header = one(top, 'header');
  marked(header);
  const h = sequence(header, [
    ['static', 1, 1],
    ['mutable', 1, 1],
  ]);
  const stat = one(h, 'static');
  onlyAttributes(stat, []);
  const s = sequence(stat, [
    ['TransactionID', 0, 1],
    ['NumSegments', 0, 1],
  ]);
  const mutable = one(h, 'mutable');
  onlyAttributes(mutable, []);
  const m = sequence(mutable, [
    ['TransactionPhase', 1, 1],
    ['SegmentNumber', 0, 1],
    ['OrderID', 0, 1],
    ['ReturnCode', 1, 1],
    ['ReportText', 1, 1],
  ]);
  const segment = optional(m, 'SegmentNumber');
  if (segment !== undefined) {
    leaf(segment, [['', 'lastSegment']]);
    if (attributeValue(segment, 'lastSegment') === undefined) throw refused('SegmentNumber without lastSegment');
  }
  const orderId = optional(m, 'OrderID');
  if (orderId !== undefined) leaf(orderId);
  const transactionId = optional(s, 'TransactionID');
  if (transactionId !== undefined) leaf(transactionId);
  const numSegments = optional(s, 'NumSegments');
  if (numSegments !== undefined) leaf(numSegments);

  const body = one(top, 'body');
  onlyAttributes(body, []);
  const b = sequence(body, [
    ['DataTransfer', 0, 1],
    ['ReturnCode', 1, 1],
    ['TimestampBankParameter', 0, 1],
  ]);
  const dataTransferEl = optional(b, 'DataTransfer');
  const business = one(b, 'ReturnCode');
  marked(business);
  simpleText(business);
  const timestamp = optional(b, 'TimestampBankParameter');
  if (timestamp !== undefined) {
    marked(timestamp);
    simpleText(timestamp);
  }
  return {
    authSignature: optional(top, 'AuthSignature'),
    transactionId,
    numSegments,
    phase: leaf(one(m, 'TransactionPhase')),
    segment,
    technical: leaf(one(m, 'ReturnCode')),
    reportText: leaf(one(m, 'ReportText')),
    business,
    dataTransfer: dataTransferEl === undefined ? null : shapeDataTransfer(dataTransferEl, false),
  };
}

function readPhase(el: XmlElement): TransactionPhase {
  const phase = collapseToken(simpleText(el));
  if (phase !== 'Initialisation' && phase !== 'Transfer' && phase !== 'Receipt') throw new Unusable(`unknown TransactionPhase ${phase}`);
  return phase;
}

/**
 * An `ebicsResponse` (download initialisation, transfer, receipt): shape it, verify its AuthSignature
 * against the pinned bank X002 key, and only then read its values from the signed positions.
 */
export function readSignedResponse(bytes: Uint8Array, bankX002: KeyObject): ReadResult<SignedResponse> {
  let root: XmlElement;
  let shape: SignedShape;
  try {
    root = parseStrict(bytes);
    shape = shapeSignedResponse(root);
  } catch (err) {
    return failure(err, 'untrusted_response');
  }
  const verdict = verifyAuthSignature(root, shape.authSignature, bankX002);
  if (!verdict.ok) return { ok: false, reason: 'untrusted_response', detail: verdict.detail, message: verdict.message };
  try {
    let transactionId: string | null = null;
    if (shape.transactionId !== undefined) {
      transactionId = collapseToken(simpleText(shape.transactionId));
      if (!isTransactionId(transactionId)) throw new Unusable('TransactionID is not 16 hex octets');
    }
    let segment: SignedResponse['segment'] = null;
    if (shape.segment !== undefined) {
      const lastRaw = collapseToken(attributeValue(shape.segment, 'lastSegment') ?? '');
      if (!['true', 'false', '1', '0'].includes(lastRaw)) throw new Unusable('lastSegment is not a boolean');
      segment = { number: readPositiveInteger(shape.segment), last: lastRaw === 'true' || lastRaw === '1' };
    }
    return {
      ok: true,
      value: {
        phase: readPhase(shape.phase),
        codes: { technical: readCode(shape.technical), business: readCode(shape.business) },
        reportText: simpleText(shape.reportText),
        transactionId,
        numSegments: shape.numSegments === undefined ? null : readPositiveInteger(shape.numSegments),
        segment,
        dataTransfer: shape.dataTransfer === null ? null : readDataTransfer(shape.dataTransfer),
      },
    };
  } catch (err) {
    return failure(err, 'protocol_error');
  }
}

function failure(err: unknown, structural: 'protocol_error' | 'untrusted_response'): ReadFailure {
  if (err instanceof XmlRefusal) {
    if (err.kind === 'not_well_formed') return { ok: false, reason: 'protocol_error', detail: 'not_well_formed', message: err.message };
    return { ok: false, reason: structural, detail: 'structure_refused', message: err.message };
  }
  if (err instanceof Unusable) return { ok: false, reason: 'protocol_error', detail: 'unusable_content', message: err.message };
  throw err;
}
