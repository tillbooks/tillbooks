/**
 * The act in a dialog's foot. While it is not possible it stays in its place and in reach of the keyboard, does nothing,
 * and says why on hover and on focus (S3). `busy` is the moment it runs, which needs no words.
 */
import type { ReactNode } from 'react';

import { Tooltip } from './Tooltip';

export interface DialogActProps {
  /** Why it is not possible yet; null when it is. */
  why: string | null;
  busy?: boolean;
  look?: 'primary' | 'secondary' | 'danger';
  onPress: () => void;
  children: ReactNode;
}

const LOOK = { primary: 'btn btn--primary', secondary: 'btn btn--secondary', danger: 'btn btn--danger' } as const;

export function DialogAct({ why, busy = false, look = 'primary', onPress, children }: DialogActProps) {
  // Always in the same frame: a button made anew between a press and its release would never hear of it.
  return (
    <Tooltip content={why ?? ''} suppressed={why === null}>
      <button type="button" className={LOOK[look]} aria-disabled={why !== null ? true : undefined} disabled={busy} onClick={() => why === null && onPress()}>
        {children}
      </button>
    </Tooltip>
  );
}
