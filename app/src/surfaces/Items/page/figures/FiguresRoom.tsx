/** The figures of the item's page for its boxes and tabs; a tab drawn alone reads them itself, once this person may see what goods cost. */
import { createContext, useContext, type ReactNode } from 'react';

import { useWorkspaceId } from '../../../../app/workspace';
import { useCosts } from '../parts/useCosts';
import { useFigures, type Figures } from './useFigures';

const Room = createContext<Figures | null>(null);

export const FiguresRoom = ({ figures, children }: { figures: Figures; children: ReactNode }) => <Room.Provider value={figures}>{children}</Room.Provider>;

export function useItemFigures(itemId: string): Figures {
  const given = useContext(Room);
  const workspaceId = useWorkspaceId();
  const { see } = useCosts();
  const own = useFigures(workspaceId ?? '', given === null && workspaceId !== null && see === 'yes' ? itemId : null, null, null, see === 'yes');
  return given ?? own;
}
