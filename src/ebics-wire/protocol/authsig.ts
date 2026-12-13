/**
 * authsig.ts: the X002 AuthSignature, both directions (A36 D-A36.4).
 *
 * THE ALGORITHM (EBICS 3.0 section 11.1.1, X002): XML-DSig with ONE reference,
 * `#xpointer(//*[@authenticate='true'])`, transformed and canonicalised with inclusive C14N 1.0
 * (`http://www.w3.org/TR/2001/REC-xml-c14n-20010315`), digested with SHA-256; `SignedInfo`
 * canonicalised the same way and signed RSASSA-PKCS1-v1_5 with SHA-256. `KeyInfo` and `Object`
 * remain unfilled. The old wire declared EXCLUSIVE C14N and digested bytes it assumed canonical; both
 * were wrong (round-2 N2, round-3 M2), so a correct bank would have answered 061001.
 *
 * SIGNING A REQUEST. Serialise the request, read it back with the strict tokenizer, digest the
 * inclusive canonical form of its marked elements; insert the AuthSignature, serialise and read back
 * again, canonicalise the `ds:SignedInfo` IN ITS DOCUMENT CONTEXT (so the EBICS default namespace and
 * `ds` render on it, as inclusive C14N requires); sign that with the X002 key through the keystore;
 * write the SignatureValue; then read the final bytes back once more and check that digest and
 * SignedInfo are unchanged and the signature verifies. Nothing is ever signed over a form assumed
 * canonical.
 *
 * VERIFYING A RESPONSE. `verifyAuthSignature` checks the AuthSignature of an already strictly parsed
 * response against the PINNED bank X002 key: exactly the algorithms above (anything else is
 * `signature_algorithm_refused`, never negotiated), exactly one reference with exactly that URI, a
 * digest over the canonical marked elements of the SAME tree the values are later read from, and the
 * RSA signature over the canonical SignedInfo.
 */

import { createHash, verify as cryptoVerify, constants as cryptoConstants, type KeyObject } from 'node:crypto';

import { canonicalizeAuthenticated, canonicalizeSubtree } from './c14n.js';
import { el, serializeDocument, withAuthSignature, type XmlNode } from './envelope.js';
import {
  NS,
  XmlRefusal,
  attributeValue,
  elementChildren,
  isElement,
  isXmlWhitespace,
  onlyAttributes,
  parseXmlDocument,
  simpleText,
  stripXmlWhitespace,
  type XmlElement,
} from './xml.js';

export const C14N_INCLUSIVE = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315';
export const RSA_SHA256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
export const SHA256_DIGEST = 'http://www.w3.org/2001/04/xmlenc#sha256';
export const AUTH_REFERENCE_URI = "#xpointer(//*[@authenticate='true'])";

const REQUEST_NAMESPACES: ReadonlySet<string> = new Set([NS.EBICS, NS.DS]);

function sha256B64(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('base64');
}

/** Strict base64: whitespace removed, alphabet and padding checked. Null when it is not base64. */
export function decodeBase64Strict(text: string): Buffer | null {
  const s = stripXmlWhitespace(text);
  if (s.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null;
  return Buffer.from(s, 'base64');
}

function authSignatureNode(digestB64: string, signatureB64: string): XmlNode {
  return el(
    'AuthSignature',
    undefined,
    el(
      'ds:SignedInfo',
      undefined,
      el('ds:CanonicalizationMethod', [['Algorithm', C14N_INCLUSIVE]]),
      el('ds:SignatureMethod', [['Algorithm', RSA_SHA256]]),
      el(
        'ds:Reference',
        [['URI', AUTH_REFERENCE_URI]],
        el('ds:Transforms', undefined, el('ds:Transform', [['Algorithm', C14N_INCLUSIVE]])),
        el('ds:DigestMethod', [['Algorithm', SHA256_DIGEST]]),
        el('ds:DigestValue', undefined, digestB64),
      ),
    ),
    el('ds:SignatureValue', undefined, signatureB64),
  );
}

function findAuthSignature(root: XmlElement): XmlElement {
  const found = elementChildren(root).find((c) => isElement(c, NS.EBICS, 'AuthSignature'));
  if (found === undefined) throw new Error('authsig: no AuthSignature in the signed request');
  return found;
}

function findSignedInfo(root: XmlElement): XmlElement {
  const signedInfo = elementChildren(findAuthSignature(root))[0];
  if (!isElement(signedInfo, NS.DS, 'SignedInfo')) throw new Error('authsig: no ds:SignedInfo in the signed request');
  return signedInfo;
}

export interface SignedRequest {
  /** The final document bytes, as posted. */
  bytes: Uint8Array;
  /** base64 SHA-256 over the canonical marked elements (the DigestValue). */
  digestB64: string;
  /** The exact bytes that were signed: the canonical ds:SignedInfo. */
  signedInfoC14n: string;
}

/**
 * Sign a request (see the header). `sign` is the keystore's X002 facet; `verifyKey` is the X002 public
 * key, used to verify the finished signature before the request leaves. Returns null when the keystore
 * refuses to sign (locked, unknown keyRef). Throws on an internal inconsistency (a defect, never sent).
 */
export function signRequest(opts: {
  root: XmlNode;
  sign: (data: Uint8Array) => Uint8Array | null;
  verifyKey: KeyObject;
}): SignedRequest | null {
  const read = (bytes: Uint8Array): XmlElement => parseXmlDocument(bytes, { namespaces: REQUEST_NAMESPACES });

  const digestB64 = sha256B64(canonicalizeAuthenticated(read(serializeDocument(opts.root))));
  const draft = read(serializeDocument(withAuthSignature(opts.root, authSignatureNode(digestB64, ''))));
  if (sha256B64(canonicalizeAuthenticated(draft)) !== digestB64) {
    throw new Error('authsig: inserting the AuthSignature changed the signed elements');
  }
  const signedInfoC14n = canonicalizeSubtree(findSignedInfo(draft));
  const signature = opts.sign(Buffer.from(signedInfoC14n, 'utf8'));
  if (signature === null) return null;

  const bytes = serializeDocument(withAuthSignature(opts.root, authSignatureNode(digestB64, Buffer.from(signature).toString('base64'))));
  const final = read(bytes);
  if (sha256B64(canonicalizeAuthenticated(final)) !== digestB64) throw new Error('authsig: the final request digests differently');
  if (canonicalizeSubtree(findSignedInfo(final)) !== signedInfoC14n) throw new Error('authsig: the final SignedInfo differs');
  const verified = cryptoVerify(
    'sha256',
    Buffer.from(signedInfoC14n, 'utf8'),
    { key: opts.verifyKey, padding: cryptoConstants.RSA_PKCS1_PADDING },
    Buffer.from(signature),
  );
  if (!verified) throw new Error('authsig: the keystore signature does not verify with the X002 public key');
  return { bytes, digestB64, signedInfoC14n };
}

/* ------------------------------------------------------------ response verification */

export type SignatureVerdict =
  | { ok: true }
  | {
      ok: false;
      detail: 'signature_missing' | 'signature_invalid' | 'signature_algorithm_refused' | 'structure_refused';
      message: string;
    };

function algorithmOf(el: XmlElement): string {
  onlyAttributes(el, [['', 'Algorithm']]);
  const algorithm = attributeValue(el, 'Algorithm');
  if (algorithm === undefined) throw new XmlRefusal('structure_refused', `<${el.name}> without Algorithm`);
  // Algorithm elements carry no parameters here (HMACOutputLength, XPath, InclusiveNamespaces...).
  if (elementChildren(el).length > 0 || !isXmlWhitespace(simpleTextOrEmpty(el))) {
    throw new XmlRefusal('structure_refused', `<${el.name}> with content`);
  }
  return algorithm;
}

function simpleTextOrEmpty(el: XmlElement): string {
  return el.children.map((c) => (c.type === 'text' ? c.value : '')).join('');
}

/** `ds:KeyInfo` / `ds:Object` must be absent or empty (EBICS 3.0.2 section 11.1.1: "remain unfilled"). */
function requireEmpty(el: XmlElement): void {
  if (el.attributes.length > 0 || el.children.some((c) => c.type === 'element' || !isXmlWhitespace(c.value))) {
    throw new XmlRefusal('structure_refused', `<${el.name}> must be empty`);
  }
}

/**
 * Verify the AuthSignature of a strictly parsed response against the pinned bank X002 key.
 * `authSignature` is the element found at its schema position (undefined when there is none).
 */
export function verifyAuthSignature(root: XmlElement, authSignature: XmlElement | undefined, bankX002: KeyObject): SignatureVerdict {
  if (authSignature === undefined) return { ok: false, detail: 'signature_missing', message: 'no AuthSignature' };
  try {
    onlyAttributes(authSignature, [['', 'Id']]);
    const parts = elementChildren(authSignature);
    const [signedInfo, signatureValue, ...rest] = parts;
    if (!isElement(signedInfo, NS.DS, 'SignedInfo')) return { ok: false, detail: 'signature_missing', message: 'no ds:SignedInfo' };
    if (!isElement(signatureValue, NS.DS, 'SignatureValue')) return { ok: false, detail: 'signature_missing', message: 'no ds:SignatureValue' };
    let sawObject = false;
    rest.forEach((extra, k) => {
      if (k === 0 && !sawObject && isElement(extra, NS.DS, 'KeyInfo')) requireEmpty(extra);
      else if (isElement(extra, NS.DS, 'Object')) {
        sawObject = true;
        requireEmpty(extra);
      } else throw new XmlRefusal('structure_refused', `unexpected <${(extra as XmlElement).name}> in AuthSignature`);
    });

    onlyAttributes(signedInfo, [['', 'Id']]);
    const [c14nMethod, signatureMethod, reference, ...more] = elementChildren(signedInfo);
    if (!isElement(c14nMethod, NS.DS, 'CanonicalizationMethod') || !isElement(signatureMethod, NS.DS, 'SignatureMethod') || !isElement(reference, NS.DS, 'Reference')) {
      throw new XmlRefusal('structure_refused', 'ds:SignedInfo is not CanonicalizationMethod, SignatureMethod, Reference');
    }
    if (more.length > 0) throw new XmlRefusal('structure_refused', 'more than one ds:Reference');
    if (algorithmOf(c14nMethod) !== C14N_INCLUSIVE) return { ok: false, detail: 'signature_algorithm_refused', message: 'CanonicalizationMethod is not inclusive C14N 1.0' };
    if (algorithmOf(signatureMethod) !== RSA_SHA256) return { ok: false, detail: 'signature_algorithm_refused', message: 'SignatureMethod is not rsa-sha256' };

    onlyAttributes(reference, [['', 'URI'], ['', 'Id']]);
    if (attributeValue(reference, 'URI') !== AUTH_REFERENCE_URI) {
      throw new XmlRefusal('structure_refused', 'the ds:Reference URI is not the EBICS authenticate XPointer');
    }
    const [transforms, digestMethod, digestValue, ...tail] = elementChildren(reference);
    if (!isElement(transforms, NS.DS, 'Transforms') || !isElement(digestMethod, NS.DS, 'DigestMethod') || !isElement(digestValue, NS.DS, 'DigestValue') || tail.length > 0) {
      throw new XmlRefusal('structure_refused', 'ds:Reference is not Transforms, DigestMethod, DigestValue');
    }
    onlyAttributes(transforms, []);
    const transformList = elementChildren(transforms);
    if (transformList.length !== 1 || !isElement(transformList[0], NS.DS, 'Transform')) {
      throw new XmlRefusal('structure_refused', 'ds:Transforms must hold exactly one ds:Transform');
    }
    if (algorithmOf(transformList[0]) !== C14N_INCLUSIVE) return { ok: false, detail: 'signature_algorithm_refused', message: 'the Transform is not inclusive C14N 1.0' };
    if (algorithmOf(digestMethod) !== SHA256_DIGEST) return { ok: false, detail: 'signature_algorithm_refused', message: 'DigestMethod is not SHA-256' };
    onlyAttributes(digestValue, []);
    const digest = decodeBase64Strict(simpleText(digestValue));
    if (digest === null || digest.length !== 32) return { ok: false, detail: 'signature_invalid', message: 'DigestValue is not a SHA-256 value' };
    onlyAttributes(signatureValue, [['', 'Id']]);
    const signature = decodeBase64Strict(simpleText(signatureValue));
    if (signature === null || signature.length === 0) return { ok: false, detail: 'signature_invalid', message: 'SignatureValue is not base64' };

    const computed = createHash('sha256').update(canonicalizeAuthenticated(root), 'utf8').digest();
    if (!computed.equals(digest)) return { ok: false, detail: 'signature_invalid', message: 'the digest of the signed elements does not match' };
    if (bankX002.asymmetricKeyType !== 'rsa') return { ok: false, detail: 'signature_invalid', message: 'the pinned X002 key is not RSA' };
    const verified = cryptoVerify(
      'sha256',
      Buffer.from(canonicalizeSubtree(signedInfo), 'utf8'),
      { key: bankX002, padding: cryptoConstants.RSA_PKCS1_PADDING },
      signature,
    );
    if (!verified) return { ok: false, detail: 'signature_invalid', message: 'the SignatureValue does not verify with the pinned X002 key' };
    return { ok: true };
  } catch (err) {
    if (err instanceof XmlRefusal) return { ok: false, detail: 'structure_refused', message: err.message };
    throw err;
  }
}
