/**
 * Whether a key belongs to what has the focus, never to the page's shortcuts: a field, an editable cell, and every
 * part that finds its entry by typing without being a field (the shared Select, a menu, a list of options).
 * The one rule for every shortcut; a page keeps no list of its own.
 */
const TYPING =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="combobox"], [role="listbox"], [role="textbox"], [role="searchbox"], [role="spinbutton"], [role="menu"], [role="menubar"]';

export function takesTyping(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(TYPING) !== null;
}
