/**
 * The width of a text in the type of an element, without the page paying for it.
 *
 * A probe put INTO the page is expensive for a reason that does not show in the code: the stylesheet has well over a
 * hundred `:has()` rules, so any insertion makes the browser restyle the whole page before it can answer a width. On
 * a settings page of 280 rows that was 35 ms per probe in a production build, and one probe per option of every
 * dropdown froze the page for 14 seconds (43 on the dev server).
 *
 * So the probes live in ONE hidden shadow root, which the page's selectors do not see. All unknown texts of a call are
 * written first and read afterwards (one layout per call), and a width is kept per type and text, so the next dropdown
 * with the same words asks nothing. Without layout (jsdom) every width is 0.
 */

/** What decides a text's width. Longhands: the `font` shorthand reads empty when a variant cannot be written in it. */
const TYPE = [
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-stretch',
  'font-kerning',
  'font-variant-caps',
  'font-variant-ligatures',
  'font-variant-numeric',
  'font-feature-settings',
  'font-variation-settings',
  'letter-spacing',
  'word-spacing',
  'text-transform',
  'text-rendering',
] as const;

const KEEP = 5000;
const widths = new Map<string, number>();
const listeners = new Set<() => void>();
let root: ShadowRoot | null = null;
let watchingFonts = false;

function probeRoot(): ShadowRoot {
  if (root !== null && root.host.isConnected) return root;
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;visibility:hidden;pointer-events:none;contain:strict;';
  root = host.attachShadow({ mode: 'open' });
  document.body.appendChild(host);
  return root;
}

/** The widest of `texts` on one line, in the type of `el`; 0 where there is no layout. */
export function widestText(el: Element, texts: readonly string[]): number {
  const cs = window.getComputedStyle(el);
  const type = TYPE.map((p) => `${p}:${cs.getPropertyValue(p)}`).join(';');
  const key = (text: string) => `${type}\u0000${text}`;
  if (widths.size > KEEP) widths.clear();
  const unknown = [...new Set(texts)].filter((text) => !widths.has(key(text)));
  if (unknown.length > 0) {
    const box = document.createElement('div');
    box.style.cssText = type;
    const probes = unknown.map((text) => {
      const probe = document.createElement('span');
      probe.style.cssText = 'position:absolute;left:0;top:0;width:max-content;white-space:nowrap;';
      probe.textContent = text;
      box.appendChild(probe);
      return probe;
    });
    probeRoot().appendChild(box);
    // Every probe is in place before the first read, so all reads share one layout.
    probes.forEach((probe, i) => widths.set(key(unknown[i]), probe.getBoundingClientRect().width));
    box.remove();
  }
  return texts.reduce((widest, text) => Math.max(widest, widths.get(key(text)) ?? 0), 0);
}

/** Calls back when a web font has arrived, after the widths measured without it are forgotten. */
export function onFontsLoaded(listener: () => void): () => void {
  if (!watchingFonts && typeof document.fonts?.addEventListener === 'function') {
    watchingFonts = true;
    document.fonts.addEventListener('loadingdone', () => {
      widths.clear();
      for (const each of [...listeners]) each();
    });
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
