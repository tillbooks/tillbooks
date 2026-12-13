// The fixed inputs of the AuthSignature golden vectors (test/ebics-wire/golden-tool/generate.mjs writes the signed
// files next to this one; test/golden-vectors.test.mjs reads both). Synthetic values throughout.

const identity = { hostId: 'ZKBKCHZZ', partnerId: 'PARTNER01', userId: 'USER01' };
const nonce = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
const timestamp = '2026-10-01T06:00:00Z';
const TX = '3009C8CB1FF39CF58ED7832E6F5B70E1';

/** The four signed request shapes A36 section 8 names: HPB, BTD initialisation, transfer, receipt. */
export const GOLDEN_REQUESTS = {
  hpb: { identity, nonce, timestamp },
  'btd-init': {
    identity,
    nonce,
    timestamp,
    bankAuthDigestB64: Buffer.alloc(32, 0x11).toString('base64'),
    bankEncDigestB64: Buffer.alloc(32, 0x22).toString('base64'),
  },
  transfer: { hostId: identity.hostId, transactionId: TX, segmentNumber: 2, lastSegment: true },
  receipt: { hostId: identity.hostId, transactionId: TX, receiptCode: 0 },
};

const SIGNED_INFO = (indent) => {
  const n = indent ? '\n' : '';
  const i = (k) => (indent ? '  '.repeat(k) : '');
  return (
    `${i(2)}<ds:SignedInfo>${n}` +
    `${i(3)}<ds:CanonicalizationMethod Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"/>${n}` +
    `${i(3)}<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/>${n}` +
    `${i(3)}<ds:Reference URI="#xpointer(//*[@authenticate='true'])">${n}` +
    `${i(4)}<ds:Transforms>${n}${i(5)}<ds:Transform Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"/>${n}${i(4)}</ds:Transforms>${n}` +
    `${i(4)}<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>${n}` +
    `${i(4)}<ds:DigestValue></ds:DigestValue>${n}` +
    `${i(3)}</ds:Reference>${n}` +
    `${i(2)}</ds:SignedInfo>${n}` +
    `${i(2)}<ds:SignatureValue></ds:SignatureValue>${n}`
  );
};

const KEY_B64 = Buffer.alloc(48, 0x5a).toString('base64');
const WRAPPED_KEY = `${KEY_B64.slice(0, 32)}&#13;\n        ${KEY_B64.slice(32)}`;

/**
 * Bank answers in the shapes a real host may send: pretty-printed with whitespace, the ds prefix
 * declared on the root or only on AuthSignature, the EBICS namespace under a prefix, an
 * xsi:schemaLocation, attributes in an unsorted order, a character-reference CR inside base64, an
 * escaped ampersand. Each is signed by Golden.java with the synthetic test bank key.
 */
export const GOLDEN_RESPONSES = {
  'download-init.pretty.xml':
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<ebicsResponse xmlns="urn:org:ebics:H005" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" Version="H005" Revision="1">\n` +
    `  <header authenticate="true">\n` +
    `    <static>\n      <TransactionID>${TX}</TransactionID>\n      <NumSegments>2</NumSegments>\n    </static>\n` +
    `    <mutable>\n      <TransactionPhase>Initialisation</TransactionPhase>\n      <SegmentNumber lastSegment="false">1</SegmentNumber>\n` +
    `      <ReturnCode>000000</ReturnCode>\n      <ReportText>[EBICS_OK] OK &amp; fine</ReportText>\n    </mutable>\n` +
    `  </header>\n` +
    `  <AuthSignature>\n${SIGNED_INFO(true)}  </AuthSignature>\n` +
    `  <body>\n    <DataTransfer>\n      <DataEncryptionInfo authenticate="true">\n` +
    `        <EncryptionPubKeyDigest Version="E002" Algorithm="http://www.w3.org/2001/04/xmlenc#sha256">${Buffer.alloc(32, 0x33).toString('base64')}</EncryptionPubKeyDigest>\n` +
    `        <TransactionKey>${WRAPPED_KEY}</TransactionKey>\n` +
    `      </DataEncryptionInfo>\n      <OrderData>${Buffer.alloc(64, 0x44).toString('base64')}</OrderData>\n    </DataTransfer>\n` +
    `    <ReturnCode authenticate="true">000000</ReturnCode>\n` +
    `    <TimestampBankParameter authenticate="true">2026-10-01T06:00:01.000Z</TimestampBankParameter>\n` +
    `  </body>\n</ebicsResponse>\n`,

  'download-init.ds-on-authsignature.xml':
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<ebicsResponse xmlns="urn:org:ebics:H005" Revision="1" Version="H005">` +
    `<header authenticate="true"><static><TransactionID>${TX}</TransactionID><NumSegments>1</NumSegments></static>` +
    `<mutable><TransactionPhase>Initialisation</TransactionPhase><SegmentNumber lastSegment="true">1</SegmentNumber>` +
    `<OrderID>N013</OrderID><ReturnCode>000000</ReturnCode><ReportText>[EBICS_OK] OK</ReportText></mutable></header>` +
    `<AuthSignature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${SIGNED_INFO(false)}</AuthSignature>` +
    `<body><DataTransfer><DataEncryptionInfo authenticate="true">` +
    `<EncryptionPubKeyDigest Algorithm="http://www.w3.org/2001/04/xmlenc#sha256" Version="E002">${Buffer.alloc(32, 0x33).toString('base64')}</EncryptionPubKeyDigest>` +
    `<TransactionKey>${KEY_B64}</TransactionKey></DataEncryptionInfo><OrderData>${Buffer.alloc(16, 0x44).toString('base64')}</OrderData></DataTransfer>` +
    `<ReturnCode authenticate="true">000000</ReturnCode></body></ebicsResponse>`,

  'receipt.prefixed.xml':
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<e:ebicsResponse xmlns:e="urn:org:ebics:H005" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" Version="H005" Revision="1">` +
    `<e:header authenticate="true"><e:static><e:TransactionID>${TX}</e:TransactionID></e:static>` +
    `<e:mutable><e:TransactionPhase>Receipt</e:TransactionPhase><e:ReturnCode>011000</e:ReturnCode>` +
    `<e:ReportText>[EBICS_DOWNLOAD_POSTPROCESS_DONE] Positive acknowledgement received</e:ReportText></e:mutable></e:header>` +
    `<e:AuthSignature>${SIGNED_INFO(false)}</e:AuthSignature>` +
    `<e:body><e:ReturnCode authenticate="true">000000</e:ReturnCode></e:body></e:ebicsResponse>`,

  'transfer.xsi.xml':
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<ebicsResponse xmlns="urn:org:ebics:H005" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ` +
    `xsi:schemaLocation="urn:org:ebics:H005 ebics_response_H005.xsd" Version="H005" Revision="1">\n` +
    `<header authenticate="true"><static><TransactionID>${TX}</TransactionID></static>` +
    `<mutable><TransactionPhase>Transfer</TransactionPhase><SegmentNumber lastSegment="true">2</SegmentNumber>` +
    `<ReturnCode>000000</ReturnCode><ReportText>[EBICS_OK] OK</ReportText></mutable></header>\n` +
    `<AuthSignature>${SIGNED_INFO(false)}</AuthSignature>\n` +
    `<body><DataTransfer><OrderData>${Buffer.alloc(32, 0x55).toString('base64')}</OrderData></DataTransfer>` +
    `<ReturnCode authenticate="true">000000</ReturnCode></body>\n</ebicsResponse>\n`,
};

/** What the wire must read from each golden response once its signature verifies. */
export const GOLDEN_RESPONSE_VALUES = {
  'download-init.pretty.xml': { phase: 'Initialisation', technical: '000000', business: '000000', transactionId: TX, numSegments: 2, segment: { number: 1, last: false } },
  'download-init.ds-on-authsignature.xml': { phase: 'Initialisation', technical: '000000', business: '000000', transactionId: TX, numSegments: 1, segment: { number: 1, last: true } },
  'receipt.prefixed.xml': { phase: 'Receipt', technical: '011000', business: '000000', transactionId: TX, numSegments: null, segment: null },
  'transfer.xsi.xml': { phase: 'Transfer', technical: '000000', business: '000000', transactionId: TX, numSegments: null, segment: { number: 2, last: true } },
};
