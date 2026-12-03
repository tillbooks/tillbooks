/**
 * Where the Einrichten page shows outside itself (owner answer 5 of 02.12.2026: never finished). The menu row and the
 * one Übersicht row each follow a person setting with three values: `while_open` (the default: only while
 * something is open), `always`, or `off`. The page itself stays reachable from the Einstellungen either way.
 */
import { usePref } from '../../lib/prefs';
import { useSetupStatus } from './useSetupStatus';
import type { SetupStatusView } from './model';

export type SetupPlacement = 'while_open' | 'always' | 'off';

/** Whether a placement shows, given the person's choice and the open count (unknown while the read is pending). */
export function placementShows(choice: string | undefined, openCount: number | null): boolean {
  if (choice === 'off') return false;
  if (choice === 'always') return true;
  return openCount !== null && openCount > 0;
}

/** The menu row: hidden by `setup.menu_entry`, or under `while_open` while nothing is open or the read is pending. */
export function useEinrichtenMenuHidden(workspaceId: string | null): boolean {
  const [choice] = usePref<string>('setup.menu_entry');
  const read = useSetupStatus(choice === 'while_open' || choice === undefined ? workspaceId : null);
  return !placementShows(choice, read.status?.openCount ?? null);
}

/** The Übersicht row's read: the status when the row shows, null when it does not. */
export function useEinrichtenOverviewRow(workspaceId: string | null): SetupStatusView | null | 'always' {
  const [choice] = usePref<string>('setup.overview_row');
  const read = useSetupStatus(choice === 'off' ? null : workspaceId);
  if (!placementShows(choice, read.status?.openCount ?? null)) return null;
  return read.status ?? 'always';
}
