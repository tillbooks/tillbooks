import { createContext, useContext } from 'react';

import type { Bin, LagerDoor } from './model';
import type { LagerData } from './useLager';

/** What every card of the tab shares: the figures, the unit, and who may book. */
export interface LagerContextValue {
  itemId: string;
  data: LagerData;
  bins: readonly Bin[];
  /** The unit's word. */
  unit: string;
  canWrite: boolean;
  open: (door: LagerDoor) => void;
  /** Goods here that are already booked for a later day (minus: they leave). */
  ahead: (bin: Bin) => number;
}

export const LagerContext = createContext<LagerContextValue | null>(null);

export function useLagerContext(): LagerContextValue {
  const value = useContext(LagerContext);
  if (value === null) throw new Error('useLagerContext outside LagerTab');
  return value;
}
