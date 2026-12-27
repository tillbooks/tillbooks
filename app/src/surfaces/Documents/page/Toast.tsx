/** One short answer at the foot of the page after an act, with the way back beside it. Spoken as it appears. */
import { useCallback, useEffect, useRef, useState } from 'react';

import { Overlay } from '../../../components/Overlay';

export interface ToastSpec {
  text: string;
  acts?: { label: string; run: () => void }[];
}

const STAY_MS = 6000;

export function useToast() {
  const [toast, setToast] = useState<(ToastSpec & { n: number }) | null>(null);
  const count = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hide = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    setToast(null);
  }, []);
  const stay = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const go = useCallback(() => {
    stay();
    timer.current = setTimeout(() => setToast(null), STAY_MS);
  }, [stay]);
  const show = useCallback(
    (spec: ToastSpec) => {
      setToast({ ...spec, n: ++count.current });
      go();
    },
    [go],
  );
  useEffect(() => stay, [stay]);
  return { toast, show, hide, stay, go };
}
export type Toasts = ReturnType<typeof useToast>;

export function Toast({ toasts }: { toasts: Toasts }) {
  const { toast, hide, stay, go } = toasts;
  return (
    <Overlay>
      <div className="beleg-toast-place" role="status" aria-live="polite">
        {toast !== null && (
          // Under the pointer or with the focus inside it stays: nobody has to race for «Rückgängig».
          <div key={toast.n} className="beleg-toast" onPointerEnter={stay} onPointerLeave={go} onFocus={stay} onBlur={go}>
            <span>{toast.text}</span>
            {(toast.acts ?? []).map((a) => (
              <button
                key={a.label}
                type="button"
                onClick={() => {
                  hide();
                  a.run();
                }}
              >
                {a.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </Overlay>
  );
}
