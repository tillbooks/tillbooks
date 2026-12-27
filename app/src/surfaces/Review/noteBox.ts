/**
 * The notes on their way to the books (A25 §11, D315: nobody is asked to save). Leaving a note's field stores it; this
 * box holds the words until the engine has them, whatever happens to the row, the month or the page around them:
 *
 * - one line per entry: a second note, and any act on the entry waits behind the one being stored;
 * - a note that could not be stored stays in the box and is shown with a retry, which sends the same key again, so an
 *   answer that was lost never makes two notes of one;
 * - words typed on while the first ones were being stored are the next note, without the part already stored.
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { isErr, type TillClient } from '../../lib/client';

interface Sent {
  workspaceId: string;
  text: string;
  key: string;
}

/** What stands in each field, with the workspace it was typed in: the words never follow a switch to another one. */
const drafts = new Map<string, { workspaceId: string; words: string }>();
const lines = new Map<string, Promise<void>>();
const refused = new Map<string, Sent>();
const listeners = new Set<() => void>();
let version = 0;
const changed = () => {
  version += 1;
  for (const listener of listeners) listener();
};

const wordsOf = (entryId: string): string => draftOf(entryId).trim();

/** What stands in the note field of an entry. */
export const draftOf = (entryId: string): string => drafts.get(entryId)?.words ?? '';

function setDraft(workspaceId: string, entryId: string, words: string): void {
  if (words.trim() === '') {
    drafts.delete(entryId);
    refused.delete(entryId);
  } else drafts.set(entryId, { workspaceId, words });
  changed();
}

function dropStored(workspaceId: string, entryId: string, text: string): void {
  const now = wordsOf(entryId);
  if (now === text) drafts.delete(entryId);
  else if (now.startsWith(text) && /^\s/.test(now.slice(text.length))) drafts.set(entryId, { workspaceId, words: now.slice(text.length).trimStart() });
}

/** The field of this entry has the focus: its words are still being written. */
const writing = (entryId: string): boolean => document.activeElement?.getAttribute('data-rv-note') === entryId;

/**
 * A press that leaves the field is let go first: a stored note adds a line, and a button that moved between press and
 * release would never get its click.
 */
let pressed = false;
const releases = new Set<() => void>();
const press = () => {
  pressed = true;
};
const release = () => {
  pressed = false;
  // The click follows the release in the same task.
  window.setTimeout(() => {
    for (const go of releases) go();
    releases.clear();
  }, 0);
};
const released = (): Promise<void> => (pressed ? new Promise((go) => releases.add(go)) : Promise.resolve());

export interface NoteBox {
  /** What the person types into the entry's field; nothing drops it. */
  write: (entryId: string, words: string) => void;
  /** Store what stands in the entry's field. `now`: also while the field has the focus (Enter, or an act on the entry). */
  store: (entryId: string, now?: boolean) => Promise<void>;
  /** The entry's row closes: what its field still holds goes too, but a refused note waits for the retry. */
  close: (entryId: string) => void;
  /** Entries of this workspace whose note was refused. */
  refused: readonly string[];
  retry: () => void;
}

export function useNoteBox(client: TillClient, workspaceId: string | null, onStored: (workspaceId: string, reviewId: string | null) => void): NoteBox {
  useSyncExternalStore(
    useCallback((listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }, []),
    () => version,
  );

  useEffect(() => {
    window.addEventListener('pointerdown', press, true);
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    // A native menu can swallow the release; a key pressed after it means the pointer is done.
    window.addEventListener('contextmenu', release, true);
    window.addEventListener('keydown', release, true);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('pointerdown', press, true);
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      window.removeEventListener('contextmenu', release, true);
      window.removeEventListener('keydown', release, true);
      window.removeEventListener('blur', release);
      release();
    };
  }, []);

  const store = (entryId: string, now = false): Promise<void> => {
    const run = async () => {
      if (!now) await released();
      const workspaceId = drafts.get(entryId)?.workspaceId;
      if (workspaceId === undefined) return;
      const text = wordsOf(entryId);
      if (text === '' || (!now && writing(entryId))) return;
      const before = refused.get(entryId);
      const key = before?.text === text ? before.key : `comment_entry:${workspaceId}:${entryId}:${crypto.randomUUID()}`;
      const body = await client.call('comment_entry', { workspaceId, entryId, text, idempotencyKey: key }).then((r) => r.body, () => null);
      if (body === null || isErr(body)) {
        // Dropped with Escape while it was out: there is nothing left to try again.
        if (drafts.get(entryId)?.workspaceId === workspaceId) refused.set(entryId, { workspaceId, text, key });
        changed();
        return;
      }
      refused.delete(entryId);
      dropStored(workspaceId, entryId, text);
      changed();
      const { reviewId } = body as { reviewId?: unknown };
      onStored(workspaceId, typeof reviewId === 'string' ? reviewId : null);
    };
    const line = (lines.get(entryId) ?? Promise.resolve()).then(run);
    lines.set(entryId, line);
    void line.then(() => {
      if (lines.get(entryId) === line) lines.delete(entryId);
    });
    return line;
  };

  const waiting = [...refused].filter(([, sent]) => sent.workspaceId === workspaceId).map(([entryId]) => entryId);
  return {
    write: (entryId, words) => {
      if (workspaceId !== null) setDraft(workspaceId, entryId, words);
    },
    store,
    close: (entryId) => {
      if (refused.get(entryId)?.text !== wordsOf(entryId)) void store(entryId, true);
    },
    refused: waiting,
    retry: () => waiting.forEach((entryId) => void store(entryId, true)),
  };
}
