/**
 * The undo toast of a page that stores at once (D315, DESIGN.md S23, S24; COMPONENTS.md block 17): one short line that
 * says what happened, with «Rückgängig» while it can be taken back. It leaves by itself; a refusal stays until it is
 * closed or the next act.
 *
 * EVERY ACT IS ITS OWN STEP. The button takes back the last one; Ctrl or Cmd Z takes back one after the other, the last
 * first, also after the line has gone, down to the first act on this page.
 *
 * It wears the menu editor's toast (`.rail-undo-toast`, styles/global.css), so the Studio has one look for it. The live
 * region is always in the page: a region that appears together with its words is not announced everywhere.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { useT } from '../i18n';
import { IconButton } from './IconButton';
import './UndoToast.css';
import { AlertGlyph } from './states/glyphs';

/** How long the line stands (the menu editor's and the Einstellungen's time). */
const STAYS_MS = 8000;

interface Step {
  /** What the button takes back, in words. */
  text: string;
  /** Its place among the acts of the whole page. */
  at: number;
  /**
   * Takes the act back; false when it could not (its refusal is already said). `'gone'` when there is nothing left to
   * take back, because the act was already undone another way: the step leaves the line and nothing is said.
   */
  undo: () => Promise<boolean | 'gone'>;
  mark?: string;
}

interface Said {
  text: string;
  step?: Step;
  refused?: boolean;
  /** Where a refusal can be put right. */
  way?: { label: string; run: () => void };
}

export interface UndoToast {
  /**
   * What happened, and how to take it back. `mark` names the step for the screen that said it: its button carries it as `data-undo-mark`.
   * `takes`: the part the button takes back, where it is not all of it.
   */
  say: (text: string, undo?: () => Promise<boolean | 'gone'>, mark?: string, takes?: string) => void;
  /** What was refused; nothing changed. `way` leads to where it can be put right. */
  refuse: (text: string, way?: { label: string; run: () => void }) => void;
  /** What was said is over. */
  clear: () => void;
  /** Another act of the page came after: the steps and their line go. */
  forget: () => void;
  /** Another company: every line goes, a refusal too, and an undo still on its way says nothing here. */
  reset: () => void;
  toast: ReactNode;
}

/**
 * Every line on the page (two lists, or a list beside a page's own acts). They stand in one place, so only the newest shows;
 * Ctrl or Cmd Z takes back the last act of them all, and only that.
 */
const lines = new Map<{ readonly current: readonly Step[] }, () => void>();
let acts = 0;
/** The last line that was put there, and by whom. */
const newest: { at: number; by: unknown } = { at: 0, by: null };

/** A key typed into a field is that field's own undo. */
function typing(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) && (target as HTMLInputElement).type !== 'checkbox';
}

/** `card` the menu editor's line in the corner; `pill` the dark line in the middle with a cross, the owner's pick for the pages of 26.12.2026. */
export type UndoToastLook = 'card' | 'pill';

/** `keys: false` on a page with other acts beside these: Ctrl or Cmd Z could not know which one was the last, so only the button takes back. */
/** `cross`: the way to close a pill by hand; without it the line leaves by itself, and only a refusal has one. */
export function useUndoToast(look: UndoToastLook = 'card', { keys = true, cross = look === 'pill' }: { keys?: boolean; cross?: boolean } = {}): UndoToast {
  const t = useT();
  const [said, setSaid] = useState<Said | null>(null);
  const steps = useRef<Step[]>([]);
  const running = useRef(false);
  /** The step whose button was pressed: a newer act may take its place on the line before the press is let go. */
  const pressed = useRef<Step | null>(null);

  useEffect(() => {
    if (said === null || said.refused === true) return undefined;
    const timer = window.setTimeout(() => setSaid(null), STAYS_MS);
    return () => window.clearTimeout(timer);
  }, [said]);

  const leaveOthers = useCallback(() => {
    newest.at += 1;
    newest.by = steps;
    for (const [other, leave] of lines) if (other !== steps) leave();
  }, []);
  /** The newest line of the page: every other one leaves the place to it. */
  const show = useCallback((next: Said) => {
    leaveOthers();
    setSaid(next);
  }, [leaveOthers]);
  const say = useCallback((text: string, undo?: () => Promise<boolean | 'gone'>, mark?: string, takes = text) => {
    if (undo === undefined) return show({ text });
    const step = { text: takes, undo, at: (acts += 1), ...(mark === undefined ? {} : { mark }) };
    steps.current.push(step);
    return show({ text, step });
  }, [show]);
  const refuse = useCallback((text: string, way?: { label: string; run: () => void }) => show({ text, refused: true, ...(way === undefined ? {} : { way }) }), [show]);

  const clear = useCallback(() => setSaid(null), []);
  const forget = useCallback(() => {
    steps.current = [];
    setSaid((now) => (now?.step === undefined ? now : null));
  }, []);

  const era = useRef(0);
  const reset = useCallback(() => {
    era.current += 1;
    steps.current = [];
    setSaid(null);
  }, []);

  const takeBack = useCallback(async (meant?: Step) => {
    const step = meant ?? steps.current[steps.current.length - 1];
    if (step === undefined || !steps.current.includes(step) || running.current) return;
    running.current = true;
    const since = newest.at;
    const began = era.current;
    let stood: Said | null = null;
    // The line of a newer act stays, with its button.
    setSaid((now) => {
      if (now?.step !== undefined && now.step !== step) return now;
      stood = now?.refused === true ? now : null;
      return null;
    });
    // An undo that throws took nothing back: the step stays, and the next one is not locked out.
    let done: Awaited<ReturnType<typeof step.undo>> = false;
    try {
      done = await step.undo();
    } catch {
      done = false;
    } finally {
      running.current = false;
    }
    if (began !== era.current) return;
    // Nothing was taken back: a refusal that stood still does, unless the undo said another.
    if (done === false) return setSaid((now) => now ?? stood);
    // THIS step leaves, wherever it stands by now: an act stored while the undo ran is the last one, and popping would
    // lose that act and leave this one to be taken back twice.
    const at = steps.current.lastIndexOf(step);
    if (at !== -1) steps.current.splice(at, 1);
    // The books had taken it back already: nothing untrue is said.
    if (done === 'gone') return;
    // Another list said something while the undo ran: its line stays.
    if (newest.at > since && newest.by !== steps) return;
    leaveOthers();
    // The line of such a newer act stays, with its button; so does a refusal that came meanwhile (it stays until closed).
    setSaid((now) => ((now?.step !== undefined && now.step !== step) || now?.refused === true ? now : { text: t('undoToast.undone', { what: step.text }) }));
  }, [t, leaveOthers]);

  useEffect(() => {
    lines.set(steps, () => setSaid(null));
    return () => {
      lines.delete(steps);
    };
  }, []);

  useEffect(() => {
    if (!keys) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return; // Another line took the key.
      if (event.key.toLowerCase() !== 'z' || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
      if (typing(event.target)) return;
      const mine = steps.current[steps.current.length - 1];
      if (mine === undefined || [...lines.keys()].some((other) => (other.current[other.current.length - 1]?.at ?? 0) > mine.at)) return;
      event.preventDefault();
      void takeBack();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [takeBack, keys]);

  // A press belongs to the button it began on; one that begins or ends elsewhere, and any key, holds no step.
  const offered = useRef<Step | null>(null);
  offered.current = said?.step ?? null;
  useEffect(() => {
    const onButton = (e: Event) => e.target instanceof Element && e.target.closest('[data-undo-step]') !== null;
    const down = (e: Event) => {
      pressed.current = onButton(e) ? offered.current : null;
    };
    const up = (e: Event) => {
      if (!onButton(e)) pressed.current = null;
    };
    const drop = () => {
      pressed.current = null;
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up, true);
    document.addEventListener('pointercancel', drop, true);
    document.addEventListener('keydown', drop, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('pointerup', up, true);
      document.removeEventListener('pointercancel', drop, true);
      document.removeEventListener('keydown', drop, true);
    };
  }, []);

  const refused = said?.refused === true;
  const button = look === 'pill' ? 'undo-pill__act' : 'btn btn--secondary btn--sm';
  const line = said !== null && (
    <div className="rail-undo-toast" data-look={look === 'pill' ? 'pill' : undefined} data-refused={refused ? '' : undefined}>
      {refused && <AlertGlyph />}
      <span>{said.text}</span>
      {said.step !== undefined && (
        <button
          type="button"
          className={button}
          data-undo-step=""
          data-undo-mark={said.step.mark}
          onClick={() => {
            const step = pressed.current ?? said.step;
            pressed.current = null;
            void takeBack(step);
          }}
        >
          {t('undoToast.undo')}
        </button>
      )}
      {said.way !== undefined && (
        <button
          type="button"
          className={button}
          onClick={() => {
            setSaid(null);
            said.way?.run();
          }}
        >
          {said.way.label}
        </button>
      )}
      {(refused || cross) && <IconButton icon="close" small context="" onClick={() => setSaid(null)} />}
    </div>
  );
  const toast =
    typeof document === 'undefined'
      ? null
      : createPortal(
          <>
            <div aria-live="polite">{refused ? null : line}</div>
            <div role={refused ? 'alert' : undefined}>{refused ? line : null}</div>
          </>,
          document.body,
        );
  return { say, refuse, clear, forget, reset, toast };
}
