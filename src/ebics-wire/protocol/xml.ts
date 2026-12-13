/**
 * xml.ts: the strict positional tokenizer every EBICS response is read with (A36 D-A36.4, the wire
 * CHANGE row of A36 section 6; design rev 13 section 1.1 point 1). Zero dependencies.
 *
 * WHY NOT A REGULAR EXPRESSION. The bank signs ELEMENTS, not the document. The old first-match
 * readers found a transaction key in a comment in front of a genuinely signed header, because a
 * regular expression cannot know where its match sits. This tokenizer builds the element tree, with
 * namespaces resolved, and the readers in parse.ts address values by their schema position only.
 * The same tree feeds the canonicaliser (c14n.ts), so the digest is computed over exactly the
 * elements the values are read from.
 *
 * WHAT IT ADMITS. UTF-8 only (a leading byte-order mark is skipped); an XML declaration (version
 * 1.0, encoding UTF-8 when named); elements, attributes, character data, the five predefined entity
 * references and character references. It applies XML's end-of-line normalisation (2.11) and
 * attribute-value normalisation (3.3.3, every attribute is CDATA since there is no DTD) and resolves
 * every name by namespace URI.
 *
 * WHAT IT REFUSES (as `structure_refused`, the class a wrapping attack would need): a DOCTYPE (and
 * with it every entity declaration), comments, processing instructions other than the XML
 * declaration, CDATA sections, a namespace URI the caller did not admit, a namespace undeclaration
 * (`xmlns=""`), a prefix rebound to another URI inside its scope, a declaration of the reserved
 * `xml`/`xmlns` prefixes, `xml:` attributes, an undeclared prefix, an element outside any
 * namespace, duplicate attributes, and anything after the root element except whitespace. Input
 * that is not XML at all (a truncated body, an HTML error page without a DOCTYPE, invalid UTF-8) is
 * `not_well_formed`.
 *
 * Refusing comments and CDATA outright also keeps the canonicaliser simple: C14N 1.0 without comments
 * would drop comments and flatten CDATA, but a document that needs either is not one a bank sends.
 *
 * WHAT IT COSTS (critic W5). The tokenizer runs before any signature check, on bytes from any peer
 * with a valid TLS certificate, so its work is linear in the input and bounded by hard caps that
 * refuse EARLY, as `structure_refused`: the document size (`maxBytes`, default 16 MiB: an EBICS answer
 * carries at most one 1 MB segment, about 1.4 MiB in base64), 32 attributes per element with the
 * namespace declarations counted (an EBICS element needs fewer than eight), 64 namespace declarations
 * per document (an EBICS answer declares two to four, on the root) and 64 levels of nesting. Duplicate
 * attributes are found with a set, and an element that declares nothing shares its parent's scope map
 * instead of copying it, so a wide or deep document never costs more than its length.
 */

export const NS = {
  EBICS: 'urn:org:ebics:H005',
  DS: 'http://www.w3.org/2000/09/xmldsig#',
  XSI: 'http://www.w3.org/2001/XMLSchema-instance',
  HEV: 'http://www.ebics.org/H000',
  S002: 'http://www.ebics.org/S002',
} as const;

export type XmlRefusalKind = 'not_well_formed' | 'structure_refused';

/** A refused document. `kind` separates "not XML at all" from "XML we will not read". */
export class XmlRefusal extends Error {
  readonly kind: XmlRefusalKind;
  constructor(kind: XmlRefusalKind, message: string) {
    super(message);
    this.name = 'XmlRefusal';
    this.kind = kind;
  }
}

export interface XmlAttribute {
  /** The qualified name as written (`Algorithm`, `xsi:schemaLocation`). */
  readonly name: string;
  readonly prefix: string;
  readonly local: string;
  /** The namespace URI; '' for an unprefixed attribute (attributes never take the default namespace). */
  readonly ns: string;
  /** The value after reference decoding and attribute-value normalisation. */
  readonly value: string;
}

export interface XmlDeclaration {
  /** '' for the default namespace. */
  readonly prefix: string;
  readonly uri: string;
}

export interface XmlElement {
  readonly type: 'element';
  /** The qualified name as written (`ds:SignedInfo`, `header`). */
  readonly name: string;
  readonly prefix: string;
  readonly local: string;
  /** The resolved namespace URI (never '': an element outside any namespace is refused). */
  readonly ns: string;
  /** The non-namespace attributes, in document order. */
  readonly attributes: readonly XmlAttribute[];
  /** The namespace declarations written on this element, in document order. */
  readonly declarations: readonly XmlDeclaration[];
  /** Every binding in scope on this element (prefix, '' for the default, to URI). */
  readonly scope: ReadonlyMap<string, string>;
  readonly children: readonly XmlChild[];
  readonly parent: XmlElement | null;
}

export interface XmlText {
  readonly type: 'text';
  /** Decoded character data (references resolved, line ends normalised). */
  readonly value: string;
}

export type XmlChild = XmlElement | XmlText;

export interface ParseXmlOptions {
  /** The namespace URIs a declaration may bind. Anything else is refused. */
  readonly namespaces: ReadonlySet<string>;
  /** Maximum element nesting depth (default 64). */
  readonly maxDepth?: number;
  /** Maximum document size in bytes (UTF-16 code units for a string input); default 16 MiB. */
  readonly maxBytes?: number;
}

const DEFAULT_MAX_DEPTH = 64;
/** An EBICS answer carries at most one segment of 1 MB order data (about 1.4 MiB in base64). */
export const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
/** Attributes per element, namespace declarations included (an EBICS element needs fewer than 8). */
export const MAX_ATTRIBUTES_PER_ELEMENT = 32;
/** Namespace declarations per document (an EBICS answer declares two to four, on its root). */
export const MAX_DECLARATIONS_PER_DOCUMENT = 64;

function notWellFormed(message: string): XmlRefusal {
  return new XmlRefusal('not_well_formed', message);
}

function refused(message: string): XmlRefusal {
  return new XmlRefusal('structure_refused', message);
}

/** XML 1.0 `S`: space, tab, line feed, carriage return. */
export function isXmlWhitespace(s: string): boolean {
  return /^[ \t\n\r]*$/.test(s);
}

/** Remove every XML whitespace character (base64Binary and hexBinary lexical forms allow it). */
export function stripXmlWhitespace(s: string): string {
  return s.replace(/[ \t\n\r]/g, '');
}

/** Collapse a token-typed value (xs:token): trim, and collapse inner runs to one space. */
export function collapseToken(s: string): string {
  return s.replace(/[ \t\n\r]+/g, ' ').trim();
}

// Characters XML 1.0 (production Char) does not allow anywhere in a document. CR is absent here
// because end-of-line normalisation runs first; a CR can then only come from a character reference.
const FORBIDDEN_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isXmlChar(cp: number): boolean {
  return (
    cp === 0x9 ||
    cp === 0xa ||
    cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

const PREDEFINED: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', apos: "'", quot: '"' };

/**
 * Decode the reference that starts at `raw[at]` (an '&'). Returns the replacement text and the
 * index just past the ';'. Only the predefined entities and character references exist without a DTD.
 */
function decodeReference(raw: string, at: number): { text: string; next: number } {
  const semi = raw.indexOf(';', at + 1);
  if (semi === -1 || semi - at > 12) throw notWellFormed('an "&" that does not start a reference');
  const body = raw.slice(at + 1, semi);
  if (body.startsWith('#x')) {
    if (!/^#x[0-9A-Fa-f]{1,6}$/.test(body)) throw notWellFormed(`invalid character reference &${body};`);
    const cp = Number.parseInt(body.slice(2), 16);
    if (!isXmlChar(cp)) throw notWellFormed(`character reference &${body}; names a character XML forbids`);
    return { text: String.fromCodePoint(cp), next: semi + 1 };
  }
  if (body.startsWith('#')) {
    if (!/^#[0-9]{1,7}$/.test(body)) throw notWellFormed(`invalid character reference &${body};`);
    const cp = Number.parseInt(body.slice(1), 10);
    if (!isXmlChar(cp)) throw notWellFormed(`character reference &${body}; names a character XML forbids`);
    return { text: String.fromCodePoint(cp), next: semi + 1 };
  }
  const replacement = PREDEFINED[body];
  if (replacement === undefined) throw notWellFormed(`undeclared entity &${body};`);
  return { text: replacement, next: semi + 1 };
}

/** Character data: resolve references. `]]>` may not appear in content (XML 2.4). */
function decodeCharData(raw: string): string {
  if (raw.includes(']]>')) throw notWellFormed('"]]>" in character data');
  if (!raw.includes('&')) return raw;
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const amp = raw.indexOf('&', i);
    if (amp === -1) {
      out += raw.slice(i);
      break;
    }
    out += raw.slice(i, amp);
    const ref = decodeReference(raw, amp);
    out += ref.text;
    i = ref.next;
  }
  return out;
}

/**
 * Attribute-value normalisation (XML 3.3.3) for a CDATA attribute: a literal whitespace character
 * becomes a space; a character reference contributes its character unchanged.
 */
function normaliseAttributeValue(raw: string): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i] as string;
    if (ch === '&') {
      const ref = decodeReference(raw, i);
      out += ref.text;
      i = ref.next;
      continue;
    }
    out += ch === '\t' || ch === '\n' || ch === '\r' ? ' ' : ch;
    i += 1;
  }
  return out;
}

const NAME = /[A-Za-z_][A-Za-z0-9._:-]*/y;

function splitQName(name: string): { prefix: string; local: string } {
  const colon = name.indexOf(':');
  if (colon === -1) return { prefix: '', local: name };
  const prefix = name.slice(0, colon);
  const local = name.slice(colon + 1);
  if (prefix.length === 0 || local.length === 0 || local.includes(':')) {
    throw notWellFormed(`"${name}" is not a namespace-well-formed name`);
  }
  if (!/^[A-Za-z_]/.test(local)) throw notWellFormed(`"${name}" is not a namespace-well-formed name`);
  return { prefix, local };
}

const XML_DECL =
  /^<\?xml[ \t\n]+version[ \t\n]*=[ \t\n]*(["'])1\.0\1(?:[ \t\n]+encoding[ \t\n]*=[ \t\n]*(["'])([A-Za-z][A-Za-z0-9._-]*)\2)?(?:[ \t\n]+standalone[ \t\n]*=[ \t\n]*(["'])(?:yes|no)\4)?[ \t\n]*\?>/;

const EMPTY_SCOPE: ReadonlyMap<string, string> = new Map<string, string>();

interface RawAttribute {
  name: string;
  value: string;
}

class Parser {
  private i = 0;
  private readonly maxDepth: number;
  /** Namespace declarations read so far in this document (capped: see the header). */
  private declarationCount = 0;

  constructor(
    private readonly s: string,
    private readonly namespaces: ReadonlySet<string>,
    maxDepth: number,
  ) {
    this.maxDepth = maxDepth;
  }

  parseDocument(): XmlElement {
    const s = this.s;
    if (s.startsWith('<?xml') && /[ \t\n?]/.test(s[5] ?? '')) {
      const m = XML_DECL.exec(s);
      if (m === null) throw notWellFormed('malformed XML declaration');
      const encoding = m[3];
      if (encoding !== undefined && encoding.toUpperCase() !== 'UTF-8') {
        throw refused(`encoding "${encoding}" refused: UTF-8 only`);
      }
      this.i = m[0].length;
    }
    this.skipWhitespace();
    this.refuseMarkupDeclarations('before the root element');
    if (s[this.i] !== '<') throw notWellFormed('no root element');
    const root = this.parseElement(null, 1);
    this.skipWhitespace();
    if (this.i < s.length) {
      this.refuseMarkupDeclarations('after the root element');
      throw notWellFormed('content after the root element');
    }
    return root;
  }

  private refuseMarkupDeclarations(where: string): void {
    const s = this.s;
    const i = this.i;
    if (s.startsWith('<!DOCTYPE', i)) throw refused(`DOCTYPE refused (${where})`);
    if (s.startsWith('<!--', i)) throw refused(`comment refused (${where})`);
    if (s.startsWith('<![CDATA[', i)) throw refused(`CDATA section refused (${where})`);
    if (s.startsWith('<?', i)) throw refused(`processing instruction refused (${where})`);
    if (s.startsWith('<!', i)) throw notWellFormed(`markup declaration (${where})`);
  }

  private skipWhitespace(): boolean {
    const start = this.i;
    while (this.i < this.s.length) {
      const c = this.s[this.i];
      if (c === ' ' || c === '\t' || c === '\n') this.i += 1;
      else break;
    }
    return this.i > start;
  }

  private readName(): string {
    NAME.lastIndex = this.i;
    const m = NAME.exec(this.s);
    if (m === null) throw notWellFormed(`expected a name at offset ${this.i}`);
    this.i += m[0].length;
    return m[0];
  }

  private expect(ch: string): void {
    if (this.s[this.i] !== ch) throw notWellFormed(`expected "${ch}" at offset ${this.i}`);
    this.i += 1;
  }

  private parseElement(parent: XmlElement | null, depth: number): XmlElement {
    if (depth > this.maxDepth) throw refused(`element nesting deeper than ${this.maxDepth}`);
    const s = this.s;
    this.expect('<');
    const name = this.readName();

    const raw: RawAttribute[] = [];
    const rawNames = new Set<string>();
    let selfClosing = false;
    for (;;) {
      const hadSpace = this.skipWhitespace();
      if (s.startsWith('/>', this.i)) {
        this.i += 2;
        selfClosing = true;
        break;
      }
      if (s[this.i] === '>') {
        this.i += 1;
        break;
      }
      if (this.i >= s.length) throw notWellFormed('unexpected end of document in a start tag');
      if (!hadSpace) throw notWellFormed(`missing whitespace before an attribute of <${name}>`);
      // Refuse before reading one attribute more than the cap: the cost stops here (critic W5).
      if (raw.length >= MAX_ATTRIBUTES_PER_ELEMENT) throw refused(`<${name}> carries more than ${MAX_ATTRIBUTES_PER_ELEMENT} attributes`);
      const attrName = this.readName();
      this.skipWhitespace();
      this.expect('=');
      this.skipWhitespace();
      const quote = s[this.i];
      if (quote !== '"' && quote !== "'") throw notWellFormed(`unquoted attribute value on <${name}>`);
      const end = s.indexOf(quote, this.i + 1);
      if (end === -1) throw notWellFormed('unterminated attribute value');
      const rawValue = s.slice(this.i + 1, end);
      if (rawValue.includes('<')) throw notWellFormed('"<" in an attribute value');
      this.i = end + 1;
      if (rawNames.has(attrName)) throw notWellFormed(`duplicate attribute ${attrName} on <${name}>`);
      rawNames.add(attrName);
      raw.push({ name: attrName, value: normaliseAttributeValue(rawValue) });
    }

    // Namespace declarations first: they are in scope for the element's own name and attributes.
    // An element that declares nothing shares its parent's scope map; one that declares copies it
    // once (the declaration cap bounds how often that happens in a document).
    const parentScope: ReadonlyMap<string, string> = parent?.scope ?? EMPTY_SCOPE;
    let scope: ReadonlyMap<string, string> = parentScope;
    let ownScope: Map<string, string> | null = null;
    const declarations: XmlDeclaration[] = [];
    const plain: RawAttribute[] = [];
    for (const a of raw) {
      let prefix: string | null = null;
      if (a.name === 'xmlns') prefix = '';
      else if (a.name.startsWith('xmlns:')) prefix = a.name.slice(6);
      if (prefix === null) {
        plain.push(a);
        continue;
      }
      if (prefix === 'xml' || prefix === 'xmlns') throw refused(`declaration of the reserved prefix "${prefix}" refused`);
      if (prefix.includes(':') || (prefix !== '' && !/^[A-Za-z_][A-Za-z0-9._-]*$/.test(prefix))) {
        throw notWellFormed(`invalid namespace prefix "${prefix}"`);
      }
      if (a.value === '') throw refused(`namespace undeclaration ${a.name}="" refused`);
      if (!this.namespaces.has(a.value)) throw refused(`namespace "${a.value}" is not admitted here`);
      this.declarationCount += 1;
      if (this.declarationCount > MAX_DECLARATIONS_PER_DOCUMENT) {
        throw refused(`more than ${MAX_DECLARATIONS_PER_DOCUMENT} namespace declarations in one document`);
      }
      const existing = scope.get(prefix);
      if (existing !== undefined && existing !== a.value) {
        throw refused(`prefix "${prefix || '(default)'}" rebound to another namespace`);
      }
      declarations.push({ prefix, uri: a.value });
      if (ownScope === null) {
        ownScope = new Map<string, string>(parentScope);
        scope = ownScope;
      }
      ownScope.set(prefix, a.value);
    }

    const { prefix, local } = splitQName(name);
    const ns = scope.get(prefix);
    if (ns === undefined) {
      if (prefix !== '') throw refused(`undeclared prefix "${prefix}" on <${name}>`);
      // A root in no namespace (an HTML error page, a proxy's own answer) is not an EBICS document at
      // all: that is a protocol failure, not a wrapping attempt. Below the root it is a refusal.
      if (parent === null) throw notWellFormed(`the root <${name}> is in no namespace: not an EBICS document`);
      throw refused(`<${name}> is in no namespace`);
    }

    const attributes: XmlAttribute[] = [];
    const resolvedNames = new Set<string>();
    for (const a of plain) {
      const q = splitQName(a.name);
      if (q.prefix === 'xml') throw refused(`xml: attribute ${a.name} refused`);
      let attrNs = '';
      if (q.prefix !== '') {
        const bound = scope.get(q.prefix);
        if (bound === undefined) throw refused(`undeclared prefix "${q.prefix}" on attribute ${a.name}`);
        attrNs = bound;
      }
      // A namespace URI never contains a space (only admitted URIs resolve), so this key is unique.
      const resolved = `${attrNs} ${q.local}`;
      if (resolvedNames.has(resolved)) throw refused(`duplicate attribute {${attrNs}}${q.local} on <${name}>`);
      resolvedNames.add(resolved);
      attributes.push({ name: a.name, prefix: q.prefix, local: q.local, ns: attrNs, value: a.value });
    }

    const children: XmlChild[] = [];
    const element: XmlElement = {
      type: 'element',
      name,
      prefix,
      local,
      ns,
      attributes,
      declarations,
      scope,
      children,
      parent,
    };
    if (selfClosing) return element;

    let text = '';
    const flush = (): void => {
      if (text.length > 0) {
        children.push({ type: 'text', value: text });
        text = '';
      }
    };
    for (;;) {
      if (this.i >= s.length) throw notWellFormed(`unexpected end of document inside <${name}>`);
      if (s[this.i] === '<') {
        if (s.startsWith('</', this.i)) {
          this.i += 2;
          const closing = this.readName();
          if (closing !== name) throw notWellFormed(`</${closing}> closes <${name}>`);
          this.skipWhitespace();
          this.expect('>');
          flush();
          return element;
        }
        this.refuseMarkupDeclarations(`inside <${name}>`);
        flush();
        children.push(this.parseElement(element, depth + 1));
        continue;
      }
      const next = s.indexOf('<', this.i);
      const end = next === -1 ? s.length : next;
      text += decodeCharData(s.slice(this.i, end));
      this.i = end;
    }
  }
}

/** Decode the transport bytes as UTF-8 (fatal on invalid sequences) and normalise line ends. */
function prepare(input: Uint8Array | string): string {
  let s: string;
  if (typeof input === 'string') {
    s = input;
  } else {
    try {
      // `ignoreBOM: false` (the default) strips a leading byte-order mark.
      s = new TextDecoder('utf-8', { fatal: true }).decode(input);
    } catch {
      throw notWellFormed('the response is not valid UTF-8');
    }
  }
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  s = s.replace(/\r\n?/g, '\n');
  if (FORBIDDEN_CHAR.test(s)) throw notWellFormed('a character XML forbids');
  return s;
}

/** Parse a whole document strictly. Throws `XmlRefusal`. */
export function parseXmlDocument(input: Uint8Array | string, options: ParseXmlOptions): XmlElement {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  // Before a single byte is decoded or tokenized (critic W5).
  if (input.length > maxBytes) throw refused(`a document larger than ${maxBytes} bytes`);
  return new Parser(prepare(input), options.namespaces, options.maxDepth ?? DEFAULT_MAX_DEPTH).parseDocument();
}

/* ------------------------------------------------------------ positional helpers */

/** The element children, refusing any non-whitespace text (element-only content). */
export function elementChildren(el: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  for (const c of el.children) {
    if (c.type === 'element') out.push(c);
    else if (!isXmlWhitespace(c.value)) throw refused(`text inside element-only <${el.name}>`);
  }
  return out;
}

/** The character data of a simple-content element, refusing any element child. */
export function simpleText(el: XmlElement): string {
  let out = '';
  for (const c of el.children) {
    if (c.type === 'element') throw refused(`element inside simple-content <${el.name}>`);
    out += c.value;
  }
  return out;
}

/** An attribute value by namespace and local name ('' for an unprefixed attribute). */
export function attributeValue(el: XmlElement, local: string, ns = ''): string | undefined {
  return el.attributes.find((a) => a.local === local && a.ns === ns)?.value;
}

/** Is `el` the element {ns}local? */
export function isElement(el: XmlElement | undefined, ns: string, local: string): el is XmlElement {
  return el !== undefined && el.ns === ns && el.local === local;
}

/** Refuse any attribute on `el` outside the allowed (ns, local) list. */
export function onlyAttributes(el: XmlElement, allowed: ReadonlyArray<readonly [ns: string, local: string]>): void {
  for (const a of el.attributes) {
    if (!allowed.some(([ns, local]) => a.ns === ns && a.local === local)) {
      throw refused(`unexpected attribute ${a.name} on <${el.name}>`);
    }
  }
}

/** Throw the structural refusal (for readers that walk a content model). */
export function structureRefused(message: string): XmlRefusal {
  return refused(message);
}
