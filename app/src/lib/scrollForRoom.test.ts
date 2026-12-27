import { afterEach, describe, expect, it } from 'vitest';

import { scrollForRoom } from './scrollForRoom';

/** A scroller 500px tall over 900px of content, the trigger at `at` from the scroller's top (jsdom has no layout). */
function scene({ at = 450, overflow = 'auto', travels = true, content = 900 } = {}) {
  const box = document.createElement('div');
  box.style.overflowY = overflow;
  const trigger = document.createElement('button');
  box.append(trigger);
  document.body.append(box);
  let scrolled = 0;
  Object.defineProperties(box, {
    clientHeight: { value: 500 },
    scrollHeight: { get: () => content + (parseFloat(box.style.paddingBottom) || 0) },
    scrollTop: { get: () => scrolled, set: (v: number) => (scrolled = v) },
  });
  box.getBoundingClientRect = () => new DOMRect(0, 0, 300, 500);
  trigger.getBoundingClientRect = () => new DOMRect(0, travels ? at - scrolled : at, 100, 40);
  return { box, trigger };
}

afterEach(() => document.body.replaceChildren());

describe('scrollForRoom', () => {
  it('moves the page up by exactly what is missing', () => {
    const { box, trigger } = scene();
    scrollForRoom(trigger, 120, 40);
    expect([box.scrollTop, box.style.paddingBottom]).toEqual([120, '']);
  });
  it('stops at the end of the page, and before the trigger leaves it', () => {
    const end = scene({ content: 560 });
    scrollForRoom(end.trigger, 200);
    expect(end.box.scrollTop).toBe(60);
    const head = scene({ at: 100 });
    scrollForRoom(head.trigger, 200, 200);
    expect(head.box.scrollTop).toBe(36);
    expect(head.box.style.paddingBottom, 'nothing is lent to a page that could not use it').toBe('');
  });
  it('lends a page at its end what a useful list lacks, no more, and takes it back', () => {
    const { box, trigger } = scene({ content: 520 });
    box.style.paddingBottom = '16px';
    const giveBack = scrollForRoom(trigger, 200, 100);
    expect([box.scrollTop, box.style.paddingBottom]).toEqual([100, '80px']);
    giveBack();
    expect(box.style.paddingBottom).toBe('16px');
  });
  it('leaves a page alone that does not scroll, or that the trigger does not travel with', () => {
    for (const s of [scene({ overflow: 'hidden' }), scene({ travels: false }), scene({ travels: false, content: 500 })]) {
      scrollForRoom(s.trigger, 200, 200);
      expect([s.box.scrollTop, s.box.style.paddingBottom]).toEqual([0, '']);
    }
  });
});
