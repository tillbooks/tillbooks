// The strict positional tokenizer (protocol/xml.ts) and inclusive C14N 1.0 (protocol/c14n.ts), the two
// pieces every signature on the wire now rests on (A36 D-A36.4).
//
// The C14N cross-check runs libxml2 (`xmllint --c14n`), an INDEPENDENT canonicaliser: the canonical form
// of a document's ROOT element as the apex of a document subset is, by definition, the canonical form of
// the whole document, so our output for the root must equal xmllint's byte for byte. That pins attribute
// sorting (the round-3 M2 defect), namespace rendering, escaping, whitespace and empty elements. The one
// thing it cannot show is inheritance onto a non-root apex; the golden vectors (Apache Santuario, JDK)
// pin that (test/golden-vectors.test.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NS, XmlRefusal, parseXmlDocument } from '../../dist/ebics-wire/protocol/xml.js';
import { authenticatedElements, canonicalizeAuthenticated, canonicalizeSubtree } from '../../dist/ebics-wire/protocol/c14n.js';

const ADMITTED = new Set([NS.EBICS, NS.DS, NS.XSI]);
const parse = (xml) => parseXmlDocument(xml, { namespaces: ADMITTED });

function refusal(xml) {
  try {
    parse(xml);
  } catch (err) {
    assert.ok(err instanceof XmlRefusal, `expected an XmlRefusal, got ${err}`);
    return err.kind;
  }
  return 'accepted';
}

const E = NS.EBICS;
const D = NS.DS;

test('the tokenizer refuses every construct a wrapping attack needs (structure_refused)', () => {
  const cases = {
    doctype: `<!DOCTYPE r [<!ENTITY x "y">]><r xmlns="${E}"/>`,
    commentBeforeRoot: `<!-- <TransactionKey>forged</TransactionKey> --><r xmlns="${E}"/>`,
    commentInside: `<r xmlns="${E}"><a>1</a><!-- x --></r>`,
    commentAfterRoot: `<r xmlns="${E}"/><!-- x -->`,
    processingInstruction: `<r xmlns="${E}"><?pi x?></r>`,
    cdata: `<r xmlns="${E}"><a><![CDATA[x]]></a></r>`,
    foreignNamespace: `<r xmlns="${E}" xmlns:evil="urn:evil"/>`,
    undeclaration: `<r xmlns="${E}"><a xmlns=""/></r>`,
    rebinding: `<r xmlns="${E}" xmlns:p="${D}"><p:a xmlns:p="${NS.XSI}"/></r>`,
    undeclaredPrefix: `<r xmlns="${E}"><ds:a/></r>`,
    noNamespaceChild: `<e:r xmlns:e="${E}"><e:a><b/></e:a></e:r>`,
    xmlAttribute: `<r xmlns="${E}" xml:lang="de"/>`,
    reservedPrefix: `<r xmlns="${E}" xmlns:xml="http://www.w3.org/XML/1998/namespace"/>`,
    sameExpandedAttribute: `<r xmlns="${E}" xmlns:a="${D}" xmlns:b="${D}" a:x="1" b:x="2"/>`,
    latin1: `<?xml version="1.0" encoding="ISO-8859-1"?><r xmlns="${E}"/>`,
  };
  for (const [name, xml] of Object.entries(cases)) assert.equal(refusal(xml), 'structure_refused', name);
});

test('input that is not XML at all is not_well_formed', () => {
  const cases = {
    truncated: `<r xmlns="${E}"><a>1</a>`,
    htmlPage: `<html><body>502 Bad Gateway</body>`,
    mismatchedEnd: `<r xmlns="${E}"><a></b></r>`,
    duplicateAttribute: `<r xmlns="${E}" a="1" a="2"/>`,
    unknownEntity: `<r xmlns="${E}">&nbsp;</r>`,
    bareAmpersand: `<r xmlns="${E}">a & b</r>`,
    cdataEnd: `<r xmlns="${E}">]]></r>`,
    textAfterRoot: `<r xmlns="${E}"/>x`,
    forbiddenCharRef: `<r xmlns="${E}">&#0;</r>`,
    empty: '',
  };
  for (const [name, xml] of Object.entries(cases)) assert.equal(refusal(xml), 'not_well_formed', name);
  // Invalid UTF-8 bytes.
  assert.throws(() => parseXmlDocument(Buffer.from([0x3c, 0x72, 0xff, 0x3e]), { namespaces: ADMITTED }), (e) => e.kind === 'not_well_formed');
});

test('the tokenizer resolves namespaces, references and XML normalisation', () => {
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`<?xml version="1.0" encoding="utf-8"?>\r\n<e:r xmlns:e="${E}" a="x\ty&#9;z&lt;"><e:t>a&#13;b\r\nc &amp; &#x41;</e:t></e:r>`)]);
  const root = parseXmlDocument(bom, { namespaces: ADMITTED });
  assert.equal(root.ns, E);
  assert.equal(root.local, 'r');
  assert.equal(root.attributes[0].value, 'x y\tz<', 'literal tab becomes a space, &#9; stays a tab');
  const t = root.children[0];
  assert.equal(t.local, 't');
  assert.equal(t.children[0].value, 'a\rb\nc & A', 'CRLF normalised, &#13; kept as CR');
});

test('C14N renders inherited namespaces on a non-root apex, sorted, default first', () => {
  const root = parse(`<ebicsResponse xmlns:ds="${D}" xmlns="${E}" Version="H005"><header b="2" authenticate="true" a="1"><static/></header><ds:X/></ebicsResponse>`);
  const header = root.children[0];
  assert.equal(
    canonicalizeSubtree(header),
    `<header xmlns="${E}" xmlns:ds="${D}" a="1" authenticate="true" b="2"><static></static></header>`,
  );
  // A descendant renders only what differs from its parent: nothing here.
  assert.equal(canonicalizeSubtree(root).includes('<static xmlns'), false);
});

test('the authenticated node-set is every topmost marked element, in document order', () => {
  const root = parse(
    `<r xmlns="${E}"><header authenticate="true"><x authenticate="true">1</x></header><body><a authenticate="false">2</a><b authenticate="1">3</b><c authenticate="true">4</c></body></r>`,
  );
  const names = authenticatedElements(root).map((e) => e.local);
  assert.deepEqual(names, ['header', 'c'], 'nested marks are not rendered twice; "1" and "false" are not "true"');
  assert.equal(
    canonicalizeAuthenticated(root),
    `<header xmlns="${E}" authenticate="true"><x authenticate="true">1</x></header><c xmlns="${E}" authenticate="true">4</c>`,
  );
});

/* ----------------------------------------------- independent cross-check: libxml2 */

const haveXmllint = spawnSync('xmllint', ['--version'], { stdio: 'ignore' }).status === 0;

const CROSS_CHECK_DOCUMENTS = {
  prettyResponse: `<?xml version="1.0" encoding="UTF-8"?>
<ebicsResponse xmlns="${E}" xmlns:ds="${D}" xmlns:xsi="${NS.XSI}" xsi:schemaLocation="${E} ebics_response_H005.xsd" Version="H005" Revision="1">
  <header authenticate="true">
    <static>
      <TransactionID>3009C8CB1FF39CF58ED7832E6F5B70E1</TransactionID>
      <NumSegments>1</NumSegments>
    </static>
    <mutable>
      <TransactionPhase>Initialisation</TransactionPhase>
      <SegmentNumber lastSegment="true">1</SegmentNumber>
      <ReturnCode>000000</ReturnCode>
      <ReportText>[EBICS_OK] OK &amp; &lt;fine&gt;</ReportText>
    </mutable>
  </header>
  <AuthSignature>
    <ds:SignedInfo>
      <ds:CanonicalizationMethod Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"/>
    </ds:SignedInfo>
    <ds:SignatureValue>AAAA&#13;
BBBB</ds:SignatureValue>
  </AuthSignature>
  <body>
    <ReturnCode authenticate="true">000000</ReturnCode>
  </body>
</ebicsResponse>`,
  unsortedAttributes: `<ebicsRequest xmlns="${E}" xmlns:ds="${D}" Version="H005" Revision="1"><header authenticate="true"><static><BankPubKeyDigests><Authentication Version="X002" Algorithm="http://www.w3.org/2001/04/xmlenc#sha256">abc=</Authentication></BankPubKeyDigests></static><mutable/></header><body/></ebicsRequest>`,
  prefixedEbics: `<e:ebicsResponse xmlns:e="${E}" xmlns:ds="${D}" e:Custom="1" Version="H005"><e:header authenticate="true"><e:static/></e:header></e:ebicsResponse>`,
  attributeEscapes: `<r xmlns="${E}" a="tab&#9;nl&#10;cr&#13;q&quot;lt&lt;amp&amp;gt>" b='single "q"'>t&gt;&#13;</r>`,
};

test('C14N of the root equals libxml2 xmllint --c14n byte for byte', { skip: !haveXmllint && 'xmllint unavailable' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'ebics-c14n-'));
  for (const [name, xml] of Object.entries(CROSS_CHECK_DOCUMENTS)) {
    const file = join(dir, `${name}.xml`);
    writeFileSync(file, xml);
    const res = spawnSync('xmllint', ['--c14n', file], { encoding: 'utf8' });
    assert.equal(res.status, 0, `${name}: ${res.stderr}`);
    assert.equal(canonicalizeSubtree(parse(xml)), res.stdout, name);
  }
});
