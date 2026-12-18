/**
 * D216 X1 (orchestrator, 20.11.2026, `appearance.toast_place = header`): THE PAGE HEADER'S NOTICE SLOT.
 *
 * A notice such as "1.0.0-beta.6 installiert" covers nothing, ever: it is a compact chip in the page's header row
 * (right, beside the page's Mehr), and on a phone a one-line strip under the app bar that pushes the page down.
 * The page's `SurfaceHeader` offers its slot here; the one notice (`ReleaseToast`, mounted once in the Shell)
 * renders into whichever page header is on screen. A header inside a dialog or a drawer never offers one.
 */
import { useSyncExternalStore } from 'react';

let slot: HTMLElement | null = null;
const listeners = new Set<() => void>();

function publish(next: HTMLElement | null): void {
  if (next === slot) return;
  slot = next;
  for (const l of listeners) l();
}

/** The ref callback a page header puts on its slot: it offers the slot while mounted, withdraws it on unmount. */
export function noticeSlotRef(el: HTMLElement | null): void {
  if (el !== null) {
    if (el.closest('[role="dialog"], dialog, .detail-drawer') !== null) return;
    publish(el);
    return;
  }
  // React calls the callback with null on unmount; the slot that left is gone if it is still the one in force.
  if (slot !== null && !slot.isConnected) publish(null);
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** The page header's slot on screen, or null (no page header: the notice falls back to a strip in the flow). */
export function useNoticeSlot(): HTMLElement | null {
  return useSyncExternalStore(
    subscribe,
    () => (slot !== null && slot.isConnected ? slot : null),
    () => null,
  );
}

export function resetNoticeSlotForTests(): void {
  slot = null;
}

/*
 * D276 (owner, 16.12.2026, `appearance.toast_place = menu_foot`, the default): THE MENU FOOT'S NOTICE SLOT.
 *
 * The rail's footer offers one more slot, above its status row: the update question as a small card, then the one
 * line «<version> verfügbar» or «<version> installiert». Only one rail is on screen at a time (pinned, hover-open or
 * the phone drawer), so one slot is in force; the collapsed strip offers none (it shows a ring on the status dot).
 */
let footSlot: HTMLElement | null = null;
const footListeners = new Set<() => void>();

function publishFoot(next: HTMLElement | null): void {
  if (next === footSlot) return;
  footSlot = next;
  for (const l of footListeners) l();
}

/** The ref callback the rail footer puts on its notice slot. */
export function menuFootSlotRef(el: HTMLElement | null): void {
  if (el !== null) {
    publishFoot(el);
    return;
  }
  if (footSlot !== null && !footSlot.isConnected) publishFoot(null);
}

function subscribeFoot(l: () => void): () => void {
  footListeners.add(l);
  return () => footListeners.delete(l);
}

/** The menu foot's slot on screen, or null (the collapsed strip, or no rail). */
export function useMenuFootSlot(): HTMLElement | null {
  return useSyncExternalStore(
    subscribeFoot,
    () => (footSlot !== null && footSlot.isConnected ? footSlot : null),
    () => null,
  );
}

export function resetMenuFootSlotForTests(): void {
  footSlot = null;
}
