/**
 * What a changed value says to its page: what was stored, with the way back, and that the list is to be read again. One
 * provider per page of Offene Posten; a block outside of one changes nothing and shows its values as text.
 */
import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';

import { useI18n } from '../../../i18n';
import type { ToastState } from '../../Agent/DecisionToast';
import { CAP, useCan } from '../../../lib/capabilities';
import { refusalWords, useChangeActs, type Answer, type ChangeActs } from './acts';
import { useOffers, type Offers } from './offers';

export interface Changes {
  /** The company's first offers (`offers.ts`), read once for the page. */
  offers: Offers;
  acts: ChangeActs;
  /** Why nothing was sent (no amount yet, one that cannot be read): the page's line, and nothing is read again. */
  tell: (message: string) => void;
  /** A change was stored: say it, offer the way back, read the list again. */
  changed: (message: string, undo?: { of: 'due' | 'held' | 'release' | 'standing' | 'limit' | 'head'; run: () => Promise<Answer> }) => void;
}

const ChangesContext = createContext<Changes | null>(null);

export const useChanges = (): Changes | null => useContext(ChangesContext);

export function ChangesProvider({ workspaceId, say, done, reread, children }: { workspaceId: string; say: (toast: Omit<ToastState, 'id'>) => void; /** The message goes: a change taken back leaves the old value and nothing to say. */ done: () => void; reread: () => void; children: ReactNode }) {
  const { t, locale } = useI18n();
  const acts = useChangeActs(workspaceId);
  const [mayDun, mayMaster] = [useCan(CAP.dun), useCan(CAP.manageMasterData)];
  const offers = useOffers(mayDun || mayMaster ? workspaceId : null);
  const changed = useCallback<Changes['changed']>(
    (message, undo) => {
      let running = false;
      const back = async () => {
        if (undo === undefined || running) return;
        running = true;
        const answer = await undo.run();
        running = false;
        if (answer.ok) done();
        else say({ tone: 'warn', message: refusalWords(t, locale, undo.of, answer.error) });
        reread();
      };
      say({ tone: 'success', message, ...(undo === undefined ? {} : { undo: { label: t('openItems.change.undo'), run: () => void back() } }) });
      reread();
    },
    [say, done, reread, t, locale],
  );
  const tell = useCallback((message: string) => say({ tone: 'warn', message }), [say]);
  const value = useMemo(() => ({ acts, changed, tell, offers }), [acts, changed, tell, offers]);
  return <ChangesContext.Provider value={value}>{children}</ChangesContext.Provider>;
}
