/** One line that says what happened, with «Rückgängig» where it can be taken back. It leaves by itself. */
import { useCallback, useEffect, useState, type ReactNode } from 'react';

import { useT } from '../../i18n';

const STAYS_MS = 6000;

export function useToast(): { say: (text: string, undo?: () => void) => void; toast: ReactNode } {
  const t = useT();
  const [said, setSaid] = useState<{ text: string; undo?: () => void } | null>(null);
  useEffect(() => {
    if (said === null) return undefined;
    const timer = window.setTimeout(() => setSaid(null), STAYS_MS);
    return () => window.clearTimeout(timer);
  }, [said]);
  const say = useCallback((text: string, undo?: () => void) => setSaid({ text, ...(undo !== undefined ? { undo } : {}) }), []);
  return {
    say,
    toast: (
      <div className="jl-toast" role="status" hidden={said === null}>
        {said !== null && (
          <>
            <span>{said.text}</span>
            {said.undo !== undefined && (
              <button
                type="button"
                onClick={() => {
                  setSaid(null);
                  said.undo?.();
                }}
              >
                {t('journal.undo')}
              </button>
            )}
          </>
        )}
      </div>
    ),
  };
}
