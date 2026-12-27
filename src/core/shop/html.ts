/**
 * P00 (D229), THE PRODUCT TEXT'S HTML, cleaned before it reaches a public storefront (security review,
 * 23.11.2026). A product text may be written by an agent; whatever it holds is shown to every visitor of the
 * shop. Pure, no dependency. Two modes, the setting `shop.push.body_html`:
 *
 *  - `sanitize` (default): a small allowlist. Kept: p, br, strong, em, ul, ol, li, h2, h3, h4, and a with an
 *    href that starts with `http://`, `https://` or `mailto:`. Every other attribute is dropped (href on a is the
 *    only one kept). script, style and iframe go with their content; every other tag goes and its text stays.
 *    Comments and declarations go. A stray `<` or `>` in text is escaped.
 *  - `plain_text`: every tag goes (script, style and iframe with their content), the text is escaped.
 *
 * The digest is computed over the cleaned text, so the preview shows what the shop receives.
 */

export const SHOP_BODY_HTML_MODES = ['sanitize', 'plain_text'] as const;
export type ShopBodyHtmlMode = (typeof SHOP_BODY_HTML_MODES)[number];

const ALLOWED = new Set(['p', 'br', 'strong', 'em', 'ul', 'ol', 'li', 'h2', 'h3', 'h4', 'a']);
const SAFE_HREF = /^(?:https?:\/\/|mailto:)[^\s"'<>`\\]*$/i;

/** script, style and iframe, each with its content (closed or running to the end), and every comment. */
function dropDangerous(html: string): string {
  let out = html;
  for (;;) {
    const next = out
      .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
      .replace(/<\s*(script|style|iframe)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
      .replace(/<\s*(script|style|iframe)\b[\s\S]*$/gi, '');
    if (next === out) return out;
    out = next;
  }
}

const escapeText = (t: string): string => t.replace(/</g, '&lt;').replace(/>/g, '&gt;');

function hrefOf(attrs: string): string | null {
  const m = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs);
  if (m === null) return null;
  const href = (m[1] ?? m[2] ?? m[3] ?? '').trim();
  return SAFE_HREF.test(href) ? href.replace(/&(?!amp;)/g, '&amp;') : null;
}

/** The cleaned product text (see the module note). */
export function cleanBodyHtml(raw: string, mode: ShopBodyHtmlMode): string {
  const html = dropDangerous(raw);
  let out = '';
  let last = 0;
  // Each part takes all it can and never gives back: the blanks to their end, the name to its end. Without those marks
  // the blanks after a "<" could belong to three parts, and 4,000 of them held the process ten seconds (D361).
  const tag = /<\s*(?!\s)(\/?)\s*(?!\s)(?:([a-zA-Z][a-zA-Z0-9]*)(?![a-zA-Z0-9])|(?![a-zA-Z]))([^<>]*)>|<[!?][^<>]*>/g;
  for (let m = tag.exec(html); m !== null; m = tag.exec(html)) {
    out += escapeText(html.slice(last, m.index));
    last = tag.lastIndex;
    if (mode === 'plain_text') continue;
    const name = (m[2] ?? '').toLowerCase();
    if (!ALLOWED.has(name)) continue;
    if (m[1] === '/') {
      if (name !== 'br') out += `</${name}>`;
      continue;
    }
    if (name === 'a') {
      const href = hrefOf(m[3] ?? '');
      out += href === null ? '<a>' : `<a href="${href}">`;
    } else {
      out += `<${name}>`;
    }
  }
  out += escapeText(html.slice(last));
  return out;
}
