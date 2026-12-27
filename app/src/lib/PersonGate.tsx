/**
 * No page mounts before TILL knows who is signed in: a form finds what its person had half typed, and it may only ever
 * look under that person's name (`keptStore.ts`). The frame of the page stands meanwhile, its place holds the skeleton.
 *
 * Another person is another mount, so nothing typed on screen crosses over. Without an answer the page opens after
 * `PERSON_TIMEOUT_MS` and keeps nothing; a name that comes later does not mount it anew, or it would lose what is typed.
 */
import { Fragment, useEffect, useRef, type ReactNode } from 'react';

import { useWorkspaceId } from '../app/workspace';
import { Skeleton } from '../components/states';
import { nobodyNamed, usePerson } from './person';

export const PERSON_TIMEOUT_MS = 10_000;

export function PersonGate({ children, timeoutMs = PERSON_TIMEOUT_MS }: { children: ReactNode; timeoutMs?: number }): ReactNode {
  const person = usePerson();
  // Without a company nobody is asked, and nothing is kept either (the first start, setting up).
  const waiting = useWorkspaceId() !== null && person === undefined;
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setTimeout(nobodyNamed, timeoutMs);
    return () => clearTimeout(timer);
  }, [waiting, timeoutMs]);

  const mount = useRef<{ person: string | null; count: number }>({ person: null, count: 0 });
  if (typeof person === 'string' && person !== mount.current.person) {
    mount.current = { person, count: mount.current.person === null ? mount.current.count : mount.current.count + 1 };
  }
  if (waiting) return <Skeleton rows={6} height={32} />;
  return <Fragment key={mount.current.count}>{children}</Fragment>;
}
