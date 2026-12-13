/**
 * envelope.ts: the EBICS 3.0 (H005) requests the download-only wire sends (A36): the unsecured INI
 * and HIA, the authenticated HPB, and the three phases of the one statement download (BTD
 * initialisation, transfer, receipt).
 *
 * The builders emit a small tree that `serialize` writes without whitespace, comments or self-closing
 * tags, with `xmlns` and `xmlns:ds` declared on the root. They make NO claim that the bytes are
 * canonical: the AuthSignature is computed by authsig.ts over the inclusive C14N of the SERIALISED
 * request, read back with the same strict tokenizer that reads responses (A36 D-A36.4). That is the
 * fix for the round-3 finding M2: `BankPubKeyDigests/Authentication` carries `Version` before
 * `Algorithm`, C14N sorts attributes, and a digest over the emitted order made every statement
 * download a 061001 at a correct bank. Attribute order here no longer matters.
 */

import { STATEMENT_BTF } from './transaction.js';

export const EBICS_NS = 'urn:org:ebics:H005';
export const DS_NS = 'http://www.w3.org/2000/09/xmldsig#';

export interface XmlNode {
  name: string;
  attrs?: ReadonlyArray<readonly [string, string]>;
  children?: ReadonlyArray<XmlNode | string>;
}

export function el(
  name: string,
  attrs?: ReadonlyArray<readonly [string, string]>,
  ...children: ReadonlyArray<XmlNode | string>
): XmlNode {
  const node: XmlNode = { name };
  if (attrs !== undefined && attrs.length > 0) (node as { attrs?: XmlNode['attrs'] }).attrs = attrs;
  if (children.length > 0) (node as { children?: XmlNode['children'] }).children = children;
  return node;
}

function escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
}

function escapeAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/"/g, '&quot;')
    .replace(/\t/g, '&#x9;')
    .replace(/\n/g, '&#xA;')
    .replace(/\r/g, '&#xD;');
}

/** Serialize a node: attributes in the order given, never self-closing, no whitespace, escaped. */
export function serialize(node: XmlNode): string {
  const attrs = (node.attrs ?? []).map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('');
  const children = (node.children ?? [])
    .map((c) => (typeof c === 'string' ? escapeText(c) : serialize(c)))
    .join('');
  return `<${node.name}${attrs}>${children}</${node.name}>`;
}

/** The document as POSTed: an XML declaration plus the root serialization. */
export function serializeDocument(root: XmlNode): Uint8Array {
  return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>${serialize(root)}`, 'utf8');
}

/* ------------------------------------------------------------ header pieces */

export interface EnvelopeIdentity {
  hostId: string;
  partnerId: string;
  userId: string;
}

const PRODUCT: XmlNode = el('Product', [['Language', 'de']], 'TILL EBICS wire');

const SHA256_ALG = 'http://www.w3.org/2001/04/xmlenc#sha256';

const AUTHENTICATED_ROOT_ATTRS: ReadonlyArray<readonly [string, string]> = [
  ['xmlns', EBICS_NS],
  ['xmlns:ds', DS_NS],
  ['Version', 'H005'],
  ['Revision', '1'],
];

/** ebicsUnsecuredRequest (INI / HIA): no AuthSignature, no Nonce/Timestamp (schema-prohibited). */
export function buildUnsecuredRequest(opts: {
  identity: EnvelopeIdentity;
  adminOrderType: 'INI' | 'HIA';
  orderDataB64: string;
}): XmlNode {
  const { identity } = opts;
  return el(
    'ebicsUnsecuredRequest',
    [
      ['xmlns', EBICS_NS],
      ['Version', 'H005'],
      ['Revision', '1'],
    ],
    el(
      'header',
      [['authenticate', 'true']],
      el(
        'static',
        undefined,
        el('HostID', undefined, identity.hostId),
        el('PartnerID', undefined, identity.partnerId),
        el('UserID', undefined, identity.userId),
        PRODUCT,
        el('OrderDetails', undefined, el('AdminOrderType', undefined, opts.adminOrderType)),
        el('SecurityMedium', undefined, '0000'),
      ),
      el('mutable'),
    ),
    el('body', undefined, el('DataTransfer', undefined, el('OrderData', undefined, opts.orderDataB64))),
  );
}

/**
 * ebicsNoPubKeyDigestsRequest (HPB): authenticated, Nonce + Timestamp required, empty body.
 * Returned WITHOUT the AuthSignature; authsig.ts signs and inserts it.
 */
export function buildNoPubKeyDigestsRequest(opts: {
  identity: EnvelopeIdentity;
  nonce: string;
  timestamp: string;
}): XmlNode {
  const { identity } = opts;
  return el(
    'ebicsNoPubKeyDigestsRequest',
    AUTHENTICATED_ROOT_ATTRS,
    el(
      'header',
      [['authenticate', 'true']],
      el(
        'static',
        undefined,
        el('HostID', undefined, identity.hostId),
        el('Nonce', undefined, opts.nonce),
        el('Timestamp', undefined, opts.timestamp),
        el('PartnerID', undefined, identity.partnerId),
        el('UserID', undefined, identity.userId),
        el('OrderDetails', undefined, el('AdminOrderType', undefined, 'HPB')),
        el('SecurityMedium', undefined, '0000'),
      ),
      el('mutable'),
    ),
    el('body'),
  );
}

/**
 * ebicsRequest, Initialisation phase, the one statement download: BTD with the BTF
 * EOP / CH / ZIP / camt.053 version 08 (A36 D-A36.3). Schema order of the Service block
 * (RestrictedServiceType): ServiceName, Scope, ServiceOption, Container, MsgName; the message version
 * rides as `<MsgName version="08">` (ebics_orders_H005.xsd, SIX SMPG v1.3 section 5.4.1). No
 * DateRange: a gap is filled by hand, never by a ranged download (A36 section 4.6).
 * Unsigned; authsig.ts signs and inserts the AuthSignature.
 */
export function buildBtdInitRequest(opts: {
  identity: EnvelopeIdentity;
  nonce: string;
  timestamp: string;
  bankAuthDigestB64: string;
  bankEncDigestB64: string;
}): XmlNode {
  const { identity } = opts;
  const btf = STATEMENT_BTF;
  return el(
    'ebicsRequest',
    AUTHENTICATED_ROOT_ATTRS,
    el(
      'header',
      [['authenticate', 'true']],
      el(
        'static',
        undefined,
        el('HostID', undefined, identity.hostId),
        el('Nonce', undefined, opts.nonce),
        el('Timestamp', undefined, opts.timestamp),
        el('PartnerID', undefined, identity.partnerId),
        el('UserID', undefined, identity.userId),
        PRODUCT,
        el(
          'OrderDetails',
          undefined,
          el('AdminOrderType', undefined, 'BTD'),
          el(
            'BTDOrderParams',
            undefined,
            el(
              'Service',
              undefined,
              el('ServiceName', undefined, btf.serviceName),
              el('Scope', undefined, btf.scope),
              el('Container', [['containerType', btf.containerType]]),
              el('MsgName', [['version', btf.msgVersion]], btf.msgName),
            ),
          ),
        ),
        el(
          'BankPubKeyDigests',
          undefined,
          el('Authentication', [['Version', 'X002'], ['Algorithm', SHA256_ALG]], opts.bankAuthDigestB64),
          el('Encryption', [['Version', 'E002'], ['Algorithm', SHA256_ALG]], opts.bankEncDigestB64),
        ),
        el('SecurityMedium', undefined, '0000'),
      ),
      el('mutable', undefined, el('TransactionPhase', undefined, 'Initialisation')),
    ),
    el('body'),
  );
}

/**
 * ebicsRequest, Transfer phase (download: the client requests segment N; body stays empty).
 * `lastSegment` is `use="required"` on SegmentNumber (ebics_request_H005.xsd), so it is ALWAYS
 * written, `false` before the last segment (critic W1: a download of three or more segments was
 * schema-invalid at a correct bank).
 */
export function buildTransferRequest(opts: {
  hostId: string;
  transactionId: string;
  segmentNumber: number;
  lastSegment: boolean;
}): XmlNode {
  const segAttrs: ReadonlyArray<readonly [string, string]> = [['lastSegment', opts.lastSegment ? 'true' : 'false']];
  return el(
    'ebicsRequest',
    AUTHENTICATED_ROOT_ATTRS,
    el(
      'header',
      [['authenticate', 'true']],
      el('static', undefined, el('HostID', undefined, opts.hostId), el('TransactionID', undefined, opts.transactionId)),
      el(
        'mutable',
        undefined,
        el('TransactionPhase', undefined, 'Transfer'),
        el('SegmentNumber', segAttrs, String(opts.segmentNumber)),
      ),
    ),
    el('body'),
  );
}

/**
 * ebicsRequest, Receipt phase. `TransferReceipt` is itself authenticate="true" (signed too).
 * ReceiptCode 0 = positive (the data is durably committed), 1 = negative (the bank keeps offering it).
 */
export function buildReceiptRequest(opts: { hostId: string; transactionId: string; receiptCode: 0 | 1 }): XmlNode {
  return el(
    'ebicsRequest',
    AUTHENTICATED_ROOT_ATTRS,
    el(
      'header',
      [['authenticate', 'true']],
      el('static', undefined, el('HostID', undefined, opts.hostId), el('TransactionID', undefined, opts.transactionId)),
      el('mutable', undefined, el('TransactionPhase', undefined, 'Receipt')),
    ),
    el(
      'body',
      undefined,
      el('TransferReceipt', [['authenticate', 'true']], el('ReceiptCode', undefined, String(opts.receiptCode))),
    ),
  );
}

/** Insert the AuthSignature node between header and body (its schema position). Returns a NEW root. */
export function withAuthSignature(root: XmlNode, authSignature: XmlNode): XmlNode {
  const children = root.children ?? [];
  const headerIndex = children.findIndex((c) => typeof c !== 'string' && c.name === 'header');
  if (headerIndex === -1) throw new Error('withAuthSignature: no header element');
  const next = [...children.slice(0, headerIndex + 1), authSignature, ...children.slice(headerIndex + 1)];
  const out: XmlNode = { name: root.name, children: next };
  if (root.attrs !== undefined) (out as { attrs?: XmlNode['attrs'] }).attrs = root.attrs;
  return out;
}
