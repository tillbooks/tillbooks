/** The company whose guided first start is open in this browser (pick B, 23.12.2026): a closed tab opens there again. */
const OPEN_KEY = 'till.firstStart.open';

export function markOpen(workspaceId: string | null): void {
  try {
    if (workspaceId === null) window.localStorage.removeItem(OPEN_KEY);
    else window.localStorage.setItem(OPEN_KEY, workspaceId);
  } catch {
    // Storage can refuse: the start is then found again from the first-run page only.
  }
}

export function unfinishedStart(): string | null {
  try {
    return window.localStorage.getItem(OPEN_KEY);
  } catch {
    return null;
  }
}
