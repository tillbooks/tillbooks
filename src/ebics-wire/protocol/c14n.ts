/**
 * c14n.ts: Canonical XML 1.0 (inclusive, without comments), the one canonicalisation X002 prescribes
 * for requests and responses alike (EBICS 3.0 section 11.1.1; W3C REC-xml-c14n-20010315). A36
 * D-A36.4: TILL signs every request over the output of THIS canonicaliser, run on the serialised
 * request, and verifies every authenticated response over the same output. Nothing is ever signed or
 * verified over bytes assumed canonical.
 *
 * The input is a tree from xml.ts, which has already refused comments, processing instructions,
 * CDATA, DOCTYPEs, namespace undeclarations, prefix rebinding and `xml:` attributes. What remains is
 * the core of C14N 1.0 for a document subset whose node-set is one or more complete subtrees:
 *
 *  - the apex of a subtree has no output ancestor, so it renders EVERY namespace binding in scope,
 *    inherited ones included (this is the "inclusive" in inclusive C14N, and the reason the EBICS
 *    default namespace appears on a canonical `ds:SignedInfo`); a descendant renders only bindings
 *    that differ from its parent's;
 *  - namespace declarations come first, sorted by prefix with the default first; then attributes
 *    sorted by namespace URI (unqualified first) and local name; comparison by code point;
 *  - empty elements become start-end pairs; text and attribute values are escaped exactly as C14N
 *    section 2.3 prescribes; whitespace text inside the subtree is kept.
 *
 * The digest input of an EBICS AuthSignature is the canonical form of the node-set selected by
 * `#xpointer(//*[@authenticate='true'])`: every element whose unqualified `authenticate` attribute
 * is exactly `true`, with its whole subtree, in document order. Rendered as one node-set this is the
 * concatenation of each topmost marked subtree canonicalised as an apex (a marked element inside a
 * marked element is already part of its ancestor's subtree and is not rendered twice).
 */

import type { XmlElement } from './xml.js';

function compareCodePoints(a: string, b: string): number {
  const ia = Array.from(a);
  const ib = Array.from(b);
  const n = Math.min(ia.length, ib.length);
  for (let k = 0; k < n; k += 1) {
    const d = (ia[k] as string).codePointAt(0)! - (ib[k] as string).codePointAt(0)!;
    if (d !== 0) return d;
  }
  return ia.length - ib.length;
}

function escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
}

function escapeAttribute(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/"/g, '&quot;')
    .replace(/\t/g, '&#x9;')
    .replace(/\n/g, '&#xA;')
    .replace(/\r/g, '&#xD;');
}

function render(el: XmlElement, outputParentScope: ReadonlyMap<string, string> | null, out: string[]): void {
  const bindings: Array<[string, string]> = [];
  // xml.ts shares the parent's scope map with an element that declares nothing: then no binding
  // differs, and the loop is skipped (the common case, and what keeps the render linear).
  if (el.scope !== outputParentScope) {
    for (const [prefix, uri] of el.scope) {
      if (outputParentScope !== null && outputParentScope.get(prefix) === uri) continue;
      bindings.push([prefix, uri]);
    }
  }
  // C14N's xmlns="" rule: an element without a default namespace under an output parent that had one.
  // xml.ts refuses undeclarations, so this cannot arise from a parsed tree; kept for completeness.
  if (outputParentScope !== null && !el.scope.has('') && (outputParentScope.get('') ?? '') !== '') {
    bindings.push(['', '']);
  }
  bindings.sort((a, b) => compareCodePoints(a[0], b[0]));

  const attributes = [...el.attributes].sort((a, b) => compareCodePoints(a.ns, b.ns) || compareCodePoints(a.local, b.local));

  out.push('<', el.name);
  for (const [prefix, uri] of bindings) {
    out.push(prefix === '' ? ' xmlns="' : ` xmlns:${prefix}="`, escapeAttribute(uri), '"');
  }
  for (const a of attributes) out.push(' ', a.name, '="', escapeAttribute(a.value), '"');
  out.push('>');
  for (const child of el.children) {
    if (child.type === 'text') out.push(escapeText(child.value));
    else render(child, el.scope, out);
  }
  out.push('</', el.name, '>');
}

/** The inclusive canonical form of `el` and its subtree, `el` rendered as the apex of a document subset. */
export function canonicalizeSubtree(el: XmlElement): string {
  const out: string[] = [];
  render(el, null, out);
  return out.join('');
}

/** Does `el` carry the EBICS marker exactly as the XPointer selects it (`@authenticate='true'`)? */
export function isAuthenticateMarked(el: XmlElement): boolean {
  return el.attributes.some((a) => a.ns === '' && a.local === 'authenticate' && a.value === 'true');
}

/** Every topmost element selected by `//*[@authenticate='true']`, in document order. */
export function authenticatedElements(root: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  const walk = (el: XmlElement): void => {
    if (isAuthenticateMarked(el)) {
      out.push(el);
      return; // its descendants are inside this subtree already
    }
    for (const c of el.children) if (c.type === 'element') walk(c);
  };
  walk(root);
  return out;
}

/** The AuthSignature digest input: the canonical node-set of every marked subtree, in document order. */
export function canonicalizeAuthenticated(root: XmlElement): string {
  const marked = authenticatedElements(root);
  if (marked.length === 0) throw new Error('c14n: no element carries authenticate="true"');
  return marked.map(canonicalizeSubtree).join('');
}
