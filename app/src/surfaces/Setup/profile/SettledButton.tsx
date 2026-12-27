/** A button that appears by itself, where somebody may be typing or pressing already (`useSettledPress`). */
import type { ReactNode } from 'react';

import { useSettledPress } from './useSettledPress';

export function SettledButton({ since = 0, onPress, className, disabled, children }: { since?: number; onPress: () => void; className: string; disabled?: boolean; children: ReactNode }) {
  return (
    <button type="button" className={className} disabled={disabled} {...useSettledPress(since, onPress)}>
      {children}
    </button>
  );
}
