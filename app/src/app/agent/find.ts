/** How the panel hears a question: lower case, no accents, words only. */
export const plain = (s: string): string =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** Every word typed begins a word of the question or of its other names. */
export function hears(typed: string, words: string): boolean {
  const asked = plain(typed).split(' ').filter(Boolean);
  if (asked.length === 0) return false;
  const heard = plain(words).split(' ');
  return asked.every((w) => heard.some((h) => h.startsWith(w)));
}
