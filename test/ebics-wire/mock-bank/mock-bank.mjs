/**
 * The offline, in-process, STATEFUL H005 mock bank (design.md section 6; A36 section 7, R0).
 *
 * A synchronous handler `(requestBytes) => responseBytes` injected as the wire's HttpPort, so the whole
 * protocol layer runs with zero sockets. It is deliberately an INDEPENDENT mirror implementation: its
 * own crypto (node:crypto), its own request reading (anchored patterns over the shapes it expects) and
 * its own canonical forms, built by construction rather than by the wire's tokenizer and canonicaliser.
 * A test passing means two implementations agree, not that one agrees with itself. (Both could share a
 * misreading of the standard; the golden vectors from Apache Santuario close that gap.)
 *
 * WHAT A36 R0 NEEDS FROM IT (section 7), all present here:
 *  - SIGNED responses: every `ebicsResponse` carries an AuthSignature made with the bank's X002 key over
 *    the inclusive C14N of its marked elements; one-shot faults serve a wrongly signed, tampered,
 *    unsigned or foreign-algorithm response, a response with a wrong TransactionID or SegmentNumber
 *    echo, a 17-byte transaction key, or garbage;
 *  - request checking the way a correct bank does it: the client's AuthSignature verified with its X002
 *    key over the inclusive canonical form (attributes sorted, namespaces rendered), the
 *    BankPubKeyDigests checked against the bank's CURRENT keys (091008 on a mismatch);
 *  - level-correct return codes: 091002 at the TECHNICAL level for an INI or HIA the subscriber state
 *    or IDs do not admit; one-shot injection of any code at either level for any phase (090003,
 *    091005, 091008, 091119, 091117, 061001...);
 *  - a subscriber state machine (New, INI done, HIA done, initialised, ready) with certificate checks
 *    on INI and HIA (091217 without a certificate, 091210 for a wrong keyUsage, 091219 for a
 *    certificate that does not verify or certify the key);
 *  - a bank-key rotation, a dropped response (the bank acted, the answer never arrived), and
 *    re-offering until a POSITIVE receipt (a negative receipt or none leaves the data on offer, and the
 *    next initialisation opens a new transaction for it);
 *  - a man-in-the-middle mode (`mitm: true`, fresh keys, the client's PUBLIC keys copied in): valid
 *    TLS, no bank key, statements encrypted to TILL's public E002 key and signed with its own key;
 *  - the EOP camt.053 version 08 ZIP container (containers built by the test from synthetic statements)
 *    and a CALL LOG recording every request and every `note()` in order, so a test can assert that no
 *    receipt precedes the caller's commit.
 *
 * Crypto profile (the MUST-CONFIRM defaults the wire pins, docs/design-decisions.md):
 *   AES-128-CBC, zero IV, ANSI X9.23 padding; the transaction key under the client's E002 with RSA
 *   PKCS#1 v1.5; key digests per h005 D-12 (SHA-256 over the certificate DER when the key was
 *   exchanged as a certificate, else the classic EBICS key hash).
 */

import {
  createCipheriv,
  createHash,
  createPublicKey,
  generateKeyPairSync,
  publicEncrypt,
  randomBytes,
  constants as cryptoConstants,
  sign as cryptoSign,
  verify as cryptoVerify,
  X509Certificate,
} from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';

import { selfSignedCertificate } from '../support/x509.mjs';

const E = 'urn:org:ebics:H005';
const DS = 'http://www.w3.org/2000/09/xmldsig#';
const SHA256_ALG = 'http://www.w3.org/2001/04/xmlenc#sha256';
const C14N_INCLUSIVE = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315';
const C14N_EXCLUSIVE = 'http://www.w3.org/2001/10/xml-exc-c14n#';
const RSA_SHA256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
const RSA_SHA1 = 'http://www.w3.org/2000/09/xmldsig#rsa-sha1';
const XPOINTER = "#xpointer(//*[@authenticate='true'])";
/** The response root's declarations, in canonical order (default namespace first, then by prefix). */
const RESPONSE_NS = ` xmlns="${E}" xmlns:ds="${DS}"`;

const td = new TextDecoder();

/* ------------------------------------------------------------------ helpers */

function b64(buf) {
  return Buffer.from(buf).toString('base64');
}

function sha256(data) {
  return createHash('sha256').update(data).digest();
}

function readTag(xml, name) {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([^<]*)</${name}>`));
  return m ? m[1] : null;
}

function readBlock(xml, name) {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
  return m ? m[1] : null;
}

/** The whole element `<name ...>...</name>` (first occurrence), start and end tags included. */
function readElement(xml, name) {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>[\\s\\S]*?</${name}>`));
  return m ? m[0] : null;
}

function publicKeyFromModExp(modulusB64, exponentB64) {
  return createPublicKey({
    key: { kty: 'RSA', n: Buffer.from(modulusB64, 'base64').toString('base64url'), e: Buffer.from(exponentB64, 'base64').toString('base64url') },
    format: 'jwk',
  });
}

/** The classic EBICS key hash (raw digest bytes): SHA-256 over "<e hex> <n hex>", no leading zeros. */
function classicKeyHash(publicKey) {
  const jwk = publicKey.export({ format: 'jwk' });
  const hex = (b64u) => Buffer.from(b64u, 'base64url').toString('hex').replace(/^0+/, '') || '0';
  return sha256(Buffer.from(`${hex(jwk.e)} ${hex(jwk.n)}`, 'ascii'));
}

/** The D-12 digest of a key: certificate DER when it was exchanged as a certificate, else classic. */
function keyDigest(publicKey, certDer) {
  return certDer ? sha256(certDer) : classicKeyHash(publicKey);
}

function padX923(buf) {
  const padLen = 16 - (buf.length % 16) || 16;
  const pad = Buffer.alloc(padLen);
  pad[padLen - 1] = padLen;
  return Buffer.concat([buf, pad]);
}

const ZERO_IV = Buffer.alloc(16);

function aesEncrypt(plain, key) {
  const c = createCipheriv('aes-128-cbc', key, ZERO_IV);
  c.setAutoPadding(false);
  return Buffer.concat([c.update(padX923(plain)), c.final()]);
}

/** keyUsage bits (bit n = RFC 5280 named bit n) of a certificate, null when absent. Independent reader. */
function keyUsageBits(der) {
  const oid = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x0f]);
  const at = der.indexOf(oid);
  if (at === -1) return null;
  // OID, [critical BOOLEAN], OCTET STRING { BIT STRING { unused, bits... } }
  let p = at + oid.length;
  if (der[p] === 0x01) p += 3;
  if (der[p] !== 0x04) return null;
  p += 2;
  if (der[p] !== 0x03) return null;
  const length = der[p + 1];
  let mask = 0;
  for (let i = 0; i < length - 1 && i < 2; i += 1) {
    const byte = der[p + 3 + i];
    for (let b = 0; b < 8; b += 1) if (byte & (0x80 >> b)) mask |= 1 << (i * 8 + b);
  }
  return mask;
}

/* ----------------------------------------------- the mock's own canonical forms */

/**
 * The inclusive canonical form of a request fragment the wire sends: no whitespace, no comments, all
 * declarations on the root. Start tags are re-emitted with their attributes sorted and empty-element
 * tags expanded; the apex gets the root's namespace declarations (inclusive C14N renders every
 * binding in scope on the apex). Independent of the wire's tokenizer.
 */
function canonicalRequestFragment(fragment, apexDeclarations) {
  let first = true;
  return fragment.replace(/<([A-Za-z][\w.:-]*)((?:\s+[^\s=/>]+\s*=\s*"[^"]*")*)\s*(\/?)>/g, (_m, name, attrs, selfClose) => {
    const list = [...attrs.matchAll(/\s+([^\s=]+)\s*=\s*"([^"]*)"/g)].map((a) => [a[1], a[2]]);
    const plain = list.filter(([k]) => k !== 'xmlns' && !k.startsWith('xmlns:')).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const declarations = first ? apexDeclarations : '';
    first = false;
    const open = `<${name}${declarations}${plain.map(([k, v]) => ` ${k}="${v}"`).join('')}>`;
    return selfClose ? `${open}</${name}>` : open;
  });
}

/** The root's namespace declarations, sorted as C14N renders them (default first, then by prefix). */
function rootDeclarations(xml) {
  const root = xml.match(/<(ebics[A-Za-z]*Request)((?:\s+[^\s=/>]+\s*=\s*"[^"]*")*)\s*>/);
  if (!root) return '';
  const decls = [...root[2].matchAll(/\s+(xmlns(?::[^\s=]+)?)\s*=\s*"([^"]*)"/g)].map((a) => [a[1], a[2]]);
  decls.sort((a, b) => {
    const pa = a[0] === 'xmlns' ? '' : a[0].slice(6);
    const pb = b[0] === 'xmlns' ? '' : b[0].slice(6);
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  });
  return decls.map(([k, v]) => ` ${k}="${v}"`).join('');
}

/** Every element carrying authenticate="true", in document order, as source fragments. */
function markedFragments(xml) {
  const parts = [];
  const re = /<([A-Za-z][\w.:-]*)((?:\s+[^\s=/>]+\s*=\s*"[^"]*")*)\s*>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    if (!/\sauthenticate\s*=\s*"true"/.test(m[2])) continue;
    const close = `</${m[1]}>`;
    const end = xml.indexOf(close, m.index);
    if (end === -1) throw new Error(`mock bank: unclosed marked element ${m[1]}`);
    parts.push(xml.slice(m.index, end + close.length));
    re.lastIndex = end + close.length;
  }
  return parts;
}

/** The canonical form of a marked element the MOCK built: its root declarations injected on the apex. */
function canonicalOwn(fragment) {
  return fragment.replace(/^<([A-Za-z][\w.:-]*)/, `<$1${RESPONSE_NS}`);
}

/* ------------------------------------------------------------- the mock bank */

/** RSA-2048 key generation dominates test time: the bank pair is cached unless `freshKeys` is asked for. */
let cachedBankKeys = null;

function bankKeyPairs(modulusLength) {
  return { auth: generateKeyPairSync('rsa', { modulusLength }), enc: generateKeyPairSync('rsa', { modulusLength }) };
}

export function createMockBank(opts = {}) {
  const hostId = opts.hostId ?? 'ZKBKCHZZ';
  const segmentBytes = opts.segmentBytes ?? 3 * 1024; // ciphertext octets per download segment
  const modulusLength = opts.modulusLength ?? 2048;
  const certificates = opts.certificates !== false; // an H005 bank serves its keys as certificates
  const subscriber = opts.subscriber ?? { partnerId: 'PARTNER01', userId: 'USER01' };
  const grantedVersion = opts.grantedMsgVersion ?? '08';

  let keys;
  if (opts.freshKeys === true || cachedBankKeys === null) {
    keys = bankKeyPairs(modulusLength);
    if (opts.freshKeys !== true) cachedBankKeys = keys;
  } else {
    keys = cachedBankKeys;
  }
  const issue = (k) => ({
    auth: k.auth,
    enc: k.enc,
    authCert: certificates ? selfSignedCertificate(k.auth, { commonName: `${hostId} X002`, purpose: 'authentication' }) : null,
    encCert: certificates ? selfSignedCertificate(k.enc, { commonName: `${hostId} E002`, purpose: 'encryption' }) : null,
  });
  let bank = issue(keys);

  const state = {
    /** client keys stored from INI/HIA: { a005|x002|e002: { publicKey, certDer } } */
    clientKeys: {},
    /** 'new' | 'ini' | 'hia' | 'initialised' | 'ready' (EBICS 3.0 subscriber states, simplified) */
    subscriber: 'new',
    iniCount: 0,
    hiaCount: 0,
    /** open download transactions: txId -> { offerId, segments, served, closed } */
    transactions: new Map(),
    /** receipts received, in order: { transactionId, receiptCode } */
    receipts: [],
    /** every request seen: { kind, xml } */
    requests: [],
    /** the call log: every request and every note, in order: { seq, kind, ... } */
    log: [],
    /** statement containers on offer until a POSITIVE receipt: { id, bytes, delivered, transactions } */
    offers: [],
    /** every init response served (for replay tests): { transactionId, bytes } */
    initResponses: [],
  };
  let seq = 0;
  const logEvent = (entry) => state.log.push({ seq: (seq += 1), ...entry });

  /** One-shot faults. */
  const faults = { responseMode: null, codes: [], transactionKeyLength: 16, replayInit: null, patches: [] };

  /* ------------------------------------------------------------ key management */

  function keyMgmtResponse({ technical, business, report, dataTransfer }) {
    const dt = dataTransfer
      ? `<DataTransfer><DataEncryptionInfo authenticate="true">` +
        `<EncryptionPubKeyDigest Algorithm="${SHA256_ALG}" Version="E002">${dataTransfer.pubKeyDigestB64}</EncryptionPubKeyDigest>` +
        `<TransactionKey>${dataTransfer.transactionKeyB64}</TransactionKey></DataEncryptionInfo>` +
        `<OrderData>${dataTransfer.orderDataB64}</OrderData></DataTransfer>`
      : '';
    return Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>` +
        `<ebicsKeyManagementResponse xmlns="${E}" xmlns:ds="${DS}" Version="H005" Revision="1">` +
        `<header authenticate="true"><static></static><mutable>` +
        `<ReturnCode>${technical}</ReturnCode><ReportText>${report}</ReportText>` +
        `</mutable></header>` +
        `<body>${dt}<ReturnCode authenticate="true">${business}</ReturnCode></body>` +
        `</ebicsKeyManagementResponse>`,
      'utf8',
    );
  }

  function takeCode(kind) {
    const i = faults.codes.findIndex((c) => c.kind === kind);
    if (i === -1) return null;
    return faults.codes.splice(i, 1)[0];
  }

  /** Read one PubKeyInfo block of INI/HIA order data; returns { publicKey, certDer } or a business code. */
  function readClientKey(block, purpose) {
    const certB64 = readTag(block, 'ds:X509Certificate');
    if (!certB64) return { code: '091217', why: 'no X.509 certificate (EBICS_X509_ONLY_X509_SUPPORT)' };
    const certDer = Buffer.from(certB64, 'base64');
    let cert;
    try {
      cert = new X509Certificate(certDer);
    } catch {
      return { code: '091219', why: 'unreadable certificate' };
    }
    if (!cert.verify(cert.publicKey)) return { code: '091219', why: 'certificate is not self-signed by its key' };
    const modulusB64 = readTag(block, 'ds:Modulus');
    const exponentB64 = readTag(block, 'ds:Exponent');
    if (modulusB64 && exponentB64) {
      const raw = publicKeyFromModExp(modulusB64, exponentB64).export({ type: 'spki', format: 'der' });
      if (!raw.equals(cert.publicKey.export({ type: 'spki', format: 'der' }))) return { code: '091219', why: 'certificate and RSAKeyValue differ' };
    }
    const now = Date.now();
    if (Date.parse(cert.validTo) < now) return { code: '091208', why: 'certificate expired' };
    if (Date.parse(cert.validFrom) > now) return { code: '091209', why: 'certificate not yet valid' };
    const ku = keyUsageBits(certDer);
    const want = purpose === 'a005' ? 0b11 : purpose === 'x002' ? 0b1 : 0b100;
    if (ku === null || (ku & want) !== want) return { code: '091210', why: `wrong keyUsage for ${purpose}` };
    return { publicKey: cert.publicKey, certDer };
  }

  function handleUnsecured(xml) {
    const adminOrderType = readTag(xml, 'AdminOrderType');
    const kind = adminOrderType === 'INI' ? 'INI' : adminOrderType === 'HIA' ? 'HIA' : `UNSECURED-${adminOrderType}`;
    state.requests.push({ kind, xml });
    logEvent({ kind });
    const injected = takeCode(kind);
    if (injected) return keyMgmtResponse({ technical: injected.technical ?? '000000', business: injected.business ?? '000000', report: '[injected]' });
    const known = readTag(xml, 'PartnerID') === subscriber.partnerId && readTag(xml, 'UserID') === subscriber.userId && readTag(xml, 'HostID') === hostId;
    const orderDataB64 = readTag(xml, 'OrderData');
    if (!orderDataB64) return keyMgmtResponse({ technical: '091010', business: '000000', report: '[EBICS_INVALID_XML] no order data' });
    const orderData = td.decode(inflateSync(Buffer.from(orderDataB64, 'base64')));
    if (kind === 'INI') {
      state.iniCount += 1;
      if (!known || !['new', 'hia'].includes(state.subscriber)) {
        return keyMgmtResponse({ technical: '091002', business: '000000', report: '[EBICS_INVALID_USER_OR_USER_STATE] INI not admissible' });
      }
      const key = readClientKey(readBlock(orderData, 'SignaturePubKeyInfo') ?? '', 'a005');
      if (key.code) return keyMgmtResponse({ technical: '000000', business: key.code, report: `[refused] ${key.why}` });
      state.clientKeys.a005 = key;
      state.subscriber = state.subscriber === 'hia' ? 'initialised' : 'ini';
    } else if (kind === 'HIA') {
      state.hiaCount += 1;
      if (!known || !['new', 'ini'].includes(state.subscriber)) {
        return keyMgmtResponse({ technical: '091002', business: '000000', report: '[EBICS_INVALID_USER_OR_USER_STATE] HIA not admissible' });
      }
      const x002 = readClientKey(readBlock(orderData, 'AuthenticationPubKeyInfo') ?? '', 'x002');
      if (x002.code) return keyMgmtResponse({ technical: '000000', business: x002.code, report: `[refused] ${x002.why}` });
      const e002 = readClientKey(readBlock(orderData, 'EncryptionPubKeyInfo') ?? '', 'e002');
      if (e002.code) return keyMgmtResponse({ technical: '000000', business: e002.code, report: `[refused] ${e002.why}` });
      state.clientKeys.x002 = x002;
      state.clientKeys.e002 = e002;
      state.subscriber = state.subscriber === 'ini' ? 'initialised' : 'hia';
    } else {
      return keyMgmtResponse({ technical: '091005', business: '000000', report: '[EBICS_INVALID_ORDER_TYPE]' });
    }
    if (state.subscriber === 'initialised' && opts.requireActivation !== true) state.subscriber = 'ready';
    return keyMgmtResponse({ technical: '000000', business: '000000', report: '[EBICS_OK] OK' });
  }

  /* ------------------------------------------------------------ request authentication */

  function verifyRequestSignature(xml) {
    if (!state.clientKeys.x002) return 'no client X002 key on file (HIA not done)';
    const authSignature = readBlock(xml, 'AuthSignature');
    if (!authSignature) return 'missing AuthSignature';
    // A correct H005 bank canonicalises with inclusive C14N only (EBICS 3.0 section 11.1.1).
    if (!authSignature.includes(`<ds:CanonicalizationMethod Algorithm="${C14N_INCLUSIVE}">`)) return 'CanonicalizationMethod is not inclusive C14N';
    if (!authSignature.includes(`<ds:Transform Algorithm="${C14N_INCLUSIVE}">`)) return 'Transform is not inclusive C14N';
    const declarations = rootDeclarations(xml);
    const payload = markedFragments(xml)
      .map((f) => canonicalRequestFragment(f, declarations))
      .join('');
    const expected = b64(sha256(Buffer.from(payload, 'utf8')));
    const digest = readTag(authSignature, 'ds:DigestValue');
    if (digest !== expected) return `DigestValue mismatch (got ${digest}, want ${expected})`;
    const signedInfo = readElement(xml, 'ds:SignedInfo');
    const signature = readTag(authSignature, 'ds:SignatureValue');
    if (!signedInfo || !signature) return 'missing SignedInfo or SignatureValue';
    const ok = cryptoVerify(
      'sha256',
      Buffer.from(canonicalRequestFragment(signedInfo, declarations), 'utf8'),
      { key: state.clientKeys.x002.publicKey, padding: cryptoConstants.RSA_PKCS1_PADDING },
      Buffer.from(signature, 'base64'),
    );
    return ok ? null : 'SignatureValue does not verify';
  }

  function expectedBankDigests() {
    return { authentication: b64(keyDigest(bank.auth.publicKey, bank.authCert)), encryption: b64(keyDigest(bank.enc.publicKey, bank.encCert)) };
  }

  function bankDigestError(xml) {
    const block = readBlock(xml, 'BankPubKeyDigests');
    if (block === null) return 'no BankPubKeyDigests';
    const expected = expectedBankDigests();
    if (readTag(block, 'Authentication') !== expected.authentication) return 'Authentication digest is not the current bank key';
    if (readTag(block, 'Encryption') !== expected.encryption) return 'Encryption digest is not the current bank key';
    return null;
  }

  /** Encrypt for the client: { pubKeyDigestB64, transactionKeyB64, cipher }. */
  function encryptForClient(plain) {
    const e002 = state.clientKeys.e002;
    if (!e002) throw new Error('mock bank: no client E002 key on file');
    const keyLength = faults.transactionKeyLength;
    faults.transactionKeyLength = 16;
    const txKey = randomBytes(keyLength);
    const cipher = aesEncrypt(deflateSync(plain), txKey.subarray(0, 16));
    const transactionKeyB64 = b64(publicEncrypt({ key: e002.publicKey, padding: cryptoConstants.RSA_PKCS1_PADDING }, txKey));
    return { pubKeyDigestB64: b64(keyDigest(e002.publicKey, e002.certDer)), transactionKeyB64, cipher };
  }

  function handleHpb(xml) {
    state.requests.push({ kind: 'HPB', xml });
    logEvent({ kind: 'HPB' });
    const injected = takeCode('HPB');
    if (injected) return keyMgmtResponse({ technical: injected.technical ?? '000000', business: injected.business ?? '000000', report: '[injected]' });
    const authErr = verifyRequestSignature(xml);
    if (authErr) return keyMgmtResponse({ technical: '061001', business: '000000', report: `[EBICS_AUTHENTICATION_FAILED] ${authErr}` });
    if (state.subscriber !== 'ready') return keyMgmtResponse({ technical: '061001', business: '000000', report: '[EBICS_AUTHENTICATION_FAILED] subscriber not activated' });
    const keyXml = (publicKey, certDer, label) => {
      const jwk = publicKey.export({ format: 'jwk' });
      const rsa = `<ds:RSAKeyValue><ds:Modulus>${b64(Buffer.from(jwk.n, 'base64url'))}</ds:Modulus><ds:Exponent>${b64(Buffer.from(jwk.e, 'base64url'))}</ds:Exponent></ds:RSAKeyValue>`;
      return certDer
        ? `<ds:X509Data><ds:X509Certificate>${b64(certDer)}</ds:X509Certificate></ds:X509Data>`
        : `<ds:X509Data><ds:X509SubjectName>CN=${hostId} ${label}</ds:X509SubjectName></ds:X509Data>${rsa}`;
    };
    const orderData =
      `<HPBResponseOrderData xmlns="${E}" xmlns:ds="${DS}">` +
      `<AuthenticationPubKeyInfo>${keyXml(bank.auth.publicKey, bank.authCert, 'X002')}<AuthenticationVersion>X002</AuthenticationVersion></AuthenticationPubKeyInfo>` +
      `<EncryptionPubKeyInfo>${keyXml(bank.enc.publicKey, bank.encCert, 'E002')}<EncryptionVersion>E002</EncryptionVersion></EncryptionPubKeyInfo>` +
      // `hpbPadding`: schema-legal whitespace that inflates the order data (a zip-bomb shaped HPB).
      ' '.repeat(opts.hpbPadding ?? 0) +
      `<HostID>${hostId}</HostID></HPBResponseOrderData>`;
    // `hpbOrderData`: rewrite the order data before it is encrypted (a bank shape the reader refuses).
    const enc = encryptForClient(Buffer.from(opts.hpbOrderData ? opts.hpbOrderData(orderData) : orderData, 'utf8'));
    return keyMgmtResponse({
      technical: '000000',
      business: '000000',
      report: '[EBICS_OK] OK',
      dataTransfer: { pubKeyDigestB64: enc.pubKeyDigestB64, transactionKeyB64: enc.transactionKeyB64, orderDataB64: b64(enc.cipher) },
    });
  }

  /* ------------------------------------------------------------ signed responses */

  /**
   * A genuinely signed `ebicsResponse`. Besides the one-shot `mode`, a queued patch (`patchNext`) may
   * reshape the descriptor BEFORE it is signed, so the wire sees a correctly signed answer whose only
   * defect is the one under test: `phase`, `segment`, `dei` (with `version`, `algorithm`), a
   * `headerRewrite` of the header text, `c14nMethod` / `c14nTransform` algorithm URIs.
   */
  function signedResponse(input) {
    const k = faults.patches.findIndex((p) => p.phase === input.phase);
    const r = k === -1 ? input : faults.patches.splice(k, 1)[0].fn({ ...input });
    const mode = r.mode ?? null;
    const tx = r.transactionId ? `<TransactionID>${r.transactionId}</TransactionID>` : '';
    const nseg = r.numSegments !== undefined ? `<NumSegments>${r.numSegments}</NumSegments>` : '';
    const seg = r.segment ? `<SegmentNumber lastSegment="${r.segment.last ? 'true' : 'false'}">${r.segment.number}</SegmentNumber>` : '';
    const rawHeader =
      `<header authenticate="true"><static>${tx}${nseg}</static><mutable><TransactionPhase>${r.phase}</TransactionPhase>${seg}` +
      `<ReturnCode>${r.technical}</ReturnCode><ReportText>${r.report}</ReportText></mutable></header>`;
    const header = r.headerRewrite ? r.headerRewrite(rawHeader) : rawHeader;
    const dei = r.dei
      ? `<DataEncryptionInfo authenticate="true"><EncryptionPubKeyDigest Algorithm="${r.dei.algorithm ?? SHA256_ALG}" Version="${r.dei.version ?? 'E002'}">${r.dei.digestB64}</EncryptionPubKeyDigest>` +
        `<TransactionKey>${r.dei.keyB64}</TransactionKey></DataEncryptionInfo>`
      : '';
    const dataTransfer = r.orderDataB64 !== undefined ? `<DataTransfer>${dei}<OrderData>${r.orderDataB64}</OrderData></DataTransfer>` : '';
    const business = `<ReturnCode authenticate="true">${r.business}</ReturnCode>`;
    const digest = b64(sha256(Buffer.from(canonicalOwn(header) + (dei ? canonicalOwn(dei) : '') + canonicalOwn(business), 'utf8')));
    const c14n = mode === 'exclusive-c14n' ? C14N_EXCLUSIVE : C14N_INCLUSIVE;
    const signatureMethod = mode === 'foreign-algorithm' ? RSA_SHA1 : RSA_SHA256;
    const signedInfo =
      `<ds:SignedInfo><ds:CanonicalizationMethod Algorithm="${r.c14nMethod ?? c14n}"></ds:CanonicalizationMethod>` +
      `<ds:SignatureMethod Algorithm="${signatureMethod}"></ds:SignatureMethod>` +
      `<ds:Reference URI="${XPOINTER}"><ds:Transforms><ds:Transform Algorithm="${r.c14nTransform ?? c14n}"></ds:Transform></ds:Transforms>` +
      `<ds:DigestMethod Algorithm="${SHA256_ALG}"></ds:DigestMethod><ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
    const signingKey = mode === 'wrong-key' ? generateKeyPairSync('rsa', { modulusLength }).privateKey : bank.auth.privateKey;
    const signature = b64(cryptoSign('sha256', Buffer.from(canonicalOwn(signedInfo), 'utf8'), signingKey));
    const authSignature = mode === 'unsigned' ? '' : `<AuthSignature>${signedInfo}<ds:SignatureValue>${signature}</ds:SignatureValue></AuthSignature>`;
    let xml =
      `<?xml version="1.0" encoding="UTF-8"?><ebicsResponse${RESPONSE_NS} Version="H005" Revision="1">` +
      `${header}${authSignature}<body>${dataTransfer}${business}</body></ebicsResponse>`;
    if (mode === 'tamper') xml = xml.replace(`<ReportText>${r.report}</ReportText>`, `<ReportText>${r.report}!</ReportText>`);
    return Buffer.from(xml, 'utf8');
  }

  function takeMode() {
    const mode = faults.responseMode;
    faults.responseMode = null;
    return mode;
  }

  function handleEbicsRequest(xml) {
    const phase = readTag(xml, 'TransactionPhase') ?? 'Initialisation';
    const mode = takeMode();
    const respond = (r) => signedResponse({ ...r, mode, phase: r.phase ?? phase });

    if (phase === 'Initialisation') {
      state.requests.push({ kind: 'BTD-INIT', xml });
      logEvent({ kind: 'BTD-INIT' });
      const authErr = verifyRequestSignature(xml);
      if (authErr) return respond({ technical: '061001', business: '000000', report: `[EBICS_AUTHENTICATION_FAILED] ${authErr}` });
      if (state.subscriber !== 'ready') return respond({ technical: '061001', business: '000000', report: '[EBICS_AUTHENTICATION_FAILED] not activated' });
      // A man in the middle (`mitm`) does not care which bank keys the client names.
      const digestErr = opts.mitm === true ? null : bankDigestError(xml);
      if (digestErr) return respond({ technical: '091008', business: '000000', report: `[EBICS_BANK_PUBKEY_UPDATE_REQUIRED] ${digestErr}` });
      const service = readBlock(xml, 'Service') ?? '';
      const btfOk =
        readTag(xml, 'AdminOrderType') === 'BTD' &&
        readTag(service, 'ServiceName') === 'EOP' &&
        readTag(service, 'Scope') === 'CH' &&
        /<Container containerType="ZIP">/.test(service) &&
        new RegExp(`<MsgName version="${grantedVersion}">camt\\.053</MsgName>`).test(service);
      if (!btfOk) return respond({ technical: '091005', business: '000000', report: '[EBICS_INVALID_ORDER_TYPE] BTF not approved' });
      if (faults.replayInit) {
        const replay = faults.replayInit;
        faults.replayInit = null;
        return replay;
      }
      const injected = takeCode('BTD');
      if (injected) {
        return respond({
          technical: injected.technical ?? '000000',
          business: injected.business ?? '000000',
          report: '[injected]',
          ...(injected.transactionId ? { transactionId: injected.transactionId } : {}),
        });
      }
      const offer = state.offers.find((o) => !o.delivered);
      if (!offer) return respond({ technical: '000000', business: '090005', report: '[EBICS_NO_DOWNLOAD_DATA_AVAILABLE] nothing to fetch' });
      const enc = encryptForClient(offer.bytes);
      const segments = [];
      for (let i = 0; i < enc.cipher.length; i += segmentBytes) segments.push(b64(enc.cipher.subarray(i, i + segmentBytes)));
      const transactionId = randomBytes(16).toString('hex').toUpperCase();
      state.transactions.set(transactionId, { offerId: offer.id, segments, served: 1, closed: false });
      offer.transactions.push(transactionId);
      const bytes = respond({
        technical: '000000',
        business: '000000',
        report: '[EBICS_OK] OK',
        transactionId,
        numSegments: segments.length,
        segment: { number: 1, last: segments.length === 1 },
        dei: { digestB64: enc.pubKeyDigestB64, keyB64: enc.transactionKeyB64 },
        orderDataB64: segments[0],
      });
      state.initResponses.push({ transactionId, bytes });
      return bytes;
    }

    const transactionId = readTag(xml, 'TransactionID');
    if (phase === 'Transfer') {
      state.requests.push({ kind: 'TRANSFER', xml });
      logEvent({ kind: 'TRANSFER', transactionId });
      const authErr = verifyRequestSignature(xml);
      if (authErr) return respond({ technical: '061001', business: '000000', report: `[EBICS_AUTHENTICATION_FAILED] ${authErr}` });
      const injected = takeCode('TRANSFER');
      if (injected) return respond({ technical: injected.technical ?? '000000', business: injected.business ?? '000000', report: '[injected]', transactionId });
      const tx = state.transactions.get(transactionId);
      if (!tx || tx.closed) return respond({ technical: '091101', business: '000000', report: '[EBICS_TX_UNKNOWN_TXID]', transactionId });
      const n = Number(readTag(xml, 'SegmentNumber'));
      if (!Number.isInteger(n) || n < 2 || n > tx.segments.length) {
        return respond({ technical: '091104', business: '000000', report: '[EBICS_TX_SEGMENT_NUMBER_EXCEEDED]', transactionId });
      }
      // ebics_request_H005.xsd: `lastSegment` is REQUIRED on every SegmentNumber (critic W1), and a
      // correct bank holds it against the segment asked for.
      const lastSegment = /<SegmentNumber\s[^>]*\blastSegment="(true|false)"[^>]*>/.exec(xml);
      if (lastSegment === null) {
        return respond({ technical: '091010', business: '000000', report: '[EBICS_INVALID_XML] SegmentNumber without lastSegment', transactionId });
      }
      if ((lastSegment[1] === 'true') !== (n === tx.segments.length)) {
        return respond({ technical: '091113', business: '000000', report: '[EBICS_INVALID_REQUEST_CONTENT] lastSegment contradicts the segment count', transactionId });
      }
      tx.served = Math.max(tx.served, n);
      const echoId = mode === 'wrong-echo' ? randomBytes(16).toString('hex').toUpperCase() : transactionId;
      const echoSeg = mode === 'wrong-segment' ? (n === 2 ? 3 : 2) : n;
      return signedResponse({
        technical: '000000',
        business: '000000',
        report: '[EBICS_OK] OK',
        phase,
        transactionId: echoId,
        segment: { number: echoSeg, last: n === tx.segments.length },
        orderDataB64: tx.segments[n - 1],
        mode: mode === 'wrong-echo' || mode === 'wrong-segment' ? null : mode,
      });
    }

    if (phase === 'Receipt') {
      const receiptCode = Number(readTag(xml, 'ReceiptCode'));
      state.requests.push({ kind: 'RECEIPT', xml });
      logEvent({ kind: 'RECEIPT', transactionId, receiptCode });
      const authErr = verifyRequestSignature(xml);
      if (authErr) return respond({ technical: '061001', business: '000000', report: `[EBICS_AUTHENTICATION_FAILED] ${authErr}`, transactionId });
      const tx = state.transactions.get(transactionId);
      if (!tx || tx.closed) return respond({ technical: '091101', business: '000000', report: '[EBICS_TX_UNKNOWN_TXID]', transactionId });
      tx.closed = true;
      state.receipts.push({ transactionId, receiptCode });
      if (receiptCode === 0) {
        const offer = state.offers.find((o) => o.id === tx.offerId);
        if (offer) offer.delivered = true;
      }
      const echoId = mode === 'wrong-echo' ? randomBytes(16).toString('hex').toUpperCase() : transactionId;
      return signedResponse({
        technical: receiptCode === 0 ? '011000' : '011001',
        business: '000000',
        report: receiptCode === 0 ? '[EBICS_DOWNLOAD_POSTPROCESS_DONE]' : '[EBICS_DOWNLOAD_POSTPROCESS_SKIPPED]',
        phase,
        transactionId: echoId,
        mode: mode === 'wrong-echo' ? null : mode,
      });
    }

    return respond({ technical: '091113', business: '000000', report: '[EBICS_INVALID_REQUEST_CONTENT] bad phase', phase: 'Initialisation' });
  }

  function handleHev(xml) {
    state.requests.push({ kind: 'HEV', xml });
    logEvent({ kind: 'HEV' });
    const versions = opts.hevVersions ?? ['H004', 'H005'];
    const versionNumbers = versions.map((v) => `<VersionNumber ProtocolVersion="${v}">${v === 'H005' ? '03.00' : '02.50'}</VersionNumber>`).join('');
    return Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><ebicsHEVResponse xmlns="http://www.ebics.org/H000">` +
        `<SystemReturnCode><ReturnCode>000000</ReturnCode><ReportText>[EBICS_OK] OK</ReportText></SystemReturnCode>${versionNumbers}</ebicsHEVResponse>`,
      'utf8',
    );
  }

  function handle(requestBytes) {
    const xml = td.decode(requestBytes);
    // Transport-level faults act AFTER the bank processed the request: the bank's state moved on.
    const transportFault = faults.responseMode === 'drop' || faults.responseMode === 'garbage' ? faults.responseMode : null;
    if (transportFault !== null) faults.responseMode = null;
    let out;
    if (xml.includes('<ebicsHEVRequest')) out = handleHev(xml);
    else if (xml.includes('<ebicsUnsecuredRequest')) out = handleUnsecured(xml);
    else if (xml.includes('<ebicsNoPubKeyDigestsRequest')) out = handleHpb(xml);
    else if (xml.includes('<ebicsRequest')) out = handleEbicsRequest(xml);
    else out = keyMgmtResponse({ technical: '091010', business: '000000', report: '[EBICS_INVALID_XML] unknown request root' });
    if (transportFault === 'drop') throw new Error('mock bank: the response was lost after the bank acted');
    if (transportFault === 'garbage') return Buffer.from('<html><body>502 Bad Gateway</body></html>', 'utf8');
    return out;
  }

  return {
    /** The synchronous handler: request bytes in, response bytes out (throws on a dropped response). */
    handle,
    /** HttpPort shape directly usable by createEbicsWire({ http }). */
    httpPort: { post: (_url, body) => handle(body) },
    state,
    hostId,
    /** Offer a statement container (EOP / camt.053 08 ZIP). It stays on offer until a POSITIVE receipt. */
    offerStatements(containerBytes) {
      const offer = { id: state.offers.length + 1, bytes: Buffer.from(containerBytes), delivered: false, transactions: [] };
      state.offers.push(offer);
      return offer;
    },
    /** Record a caller event (e.g. 'commit') in the call log, to assert ordering against the receipt. */
    note(label) {
      logEvent({ kind: 'NOTE', label });
    },
    /** The next response, whatever the order: 'wrong-key' | 'tamper' | 'unsigned' | 'foreign-algorithm' |
     *  'exclusive-c14n' | 'wrong-echo' | 'wrong-segment' | 'drop' | 'garbage'. */
    nextResponse(mode) {
      faults.responseMode = mode;
    },
    /** Answer the next request of `kind` ('INI' | 'HIA' | 'HPB' | 'BTD' | 'TRANSFER') with these codes. */
    nextCode(kind, codes) {
      faults.codes.push({ kind, ...codes });
    },
    /**
     * Reshape the next signed response of `phase` ('Initialisation' | 'Transfer' | 'Receipt') with
     * `fn(descriptor) -> descriptor` before it is signed (see `signedResponse`).
     */
    patchNext(phase, fn) {
      faults.patches.push({ phase, fn });
    },
    /** The next BTD init sends a transaction key of this many bytes (a 17-byte key must be refused). */
    nextTransactionKeyLength(n) {
      faults.transactionKeyLength = n;
    },
    /** The next BTD init is answered with these exact bytes (a replayed, genuinely signed response). */
    replayNextInit(bytes) {
      faults.replayInit = Buffer.from(bytes);
    },
    /** Activate the subscriber (with `requireActivation`, HPB and BTD answer 061001 until then). */
    activate() {
      if (state.subscriber === 'initialised') state.subscriber = 'ready';
    },
    /** Rotate the bank's X002 and E002 keys (and certificates). */
    rotateKeys() {
      bank = issue(bankKeyPairs(modulusLength));
    },
    /** The bank's public key hashes, the way the core pins them (for the connection ref). */
    bankHashes() {
      const hashes = {
        authentication: sha256(bank.auth.publicKey.export({ type: 'spki', format: 'der' })).toString('hex'),
        encryption: sha256(bank.enc.publicKey.export({ type: 'spki', format: 'der' })).toString('hex'),
        keyHashes: { authentication: classicKeyHash(bank.auth.publicKey).toString('hex'), encryption: classicKeyHash(bank.enc.publicKey).toString('hex') },
      };
      if (bank.authCert) hashes.certificateHashes = { authentication: sha256(bank.authCert).toString('hex'), encryption: sha256(bank.encCert).toString('hex') };
      return hashes;
    },
    /** The bank's public key fingerprints (SHA-256 over SPKI DER, hex). */
    bankFingerprints() {
      const h = this.bankHashes();
      return { authentication: h.authentication, encryption: h.encryption };
    },
    /** The bank's current key pairs (tests that forge a response need the PUBLIC halves only). */
    bankPublicKeys() {
      return { authentication: bank.auth.publicKey, encryption: bank.enc.publicKey };
    },
    /** Build a genuinely signed response (for tests that wrap or replay one). */
    signedResponse,
  };
}
