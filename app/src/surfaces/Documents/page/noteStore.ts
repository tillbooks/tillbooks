/** The notes on a draft's lines outlive a reload of the window: read or not, they stay until their line is touched. */
import type { Notes } from './tell';

const keyOf = (workspaceId: string, documentId: string) => `till.beleg.notes.${workspaceId}.${documentId}`;

export function readNotes(workspaceId: string, documentId: string | null): Notes {
  if (documentId === null) return {};
  try {
    return (JSON.parse(sessionStorage.getItem(keyOf(workspaceId, documentId)) ?? '{}') as Notes | null) ?? {};
  } catch {
    return {};
  }
}

export function keepNotes(workspaceId: string, documentId: string, notes: Notes): void {
  try {
    if (Object.keys(notes).length === 0) sessionStorage.removeItem(keyOf(workspaceId, documentId));
    else sessionStorage.setItem(keyOf(workspaceId, documentId), JSON.stringify(notes));
  } catch {
    // Without a store in this window they live as long as the page.
  }
}
