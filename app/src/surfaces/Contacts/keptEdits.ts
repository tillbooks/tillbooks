/**
 * The changes to contacts that were typed and not saved, on the page that lists them. An erased or deleted contact takes
 * its change with it. What was typed for a contact that was merged meanwhile becomes a change of the one that stayed: its form
 * opens with it, says under each field what stands there, and lets go of it as of any other change.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { dropKept, keptName, keptRecords, moveKept } from '../../lib/keptStore';
import { personNow } from '../../lib/person';
import type { Contact } from './model';

export interface KeptEdits {
  /** Contacts with a change that waits. */
  readonly waiting: ReadonlySet<string>;
  /** A change went with its erased contact. Said until the next form opens. */
  readonly erased: boolean;
}

/** `contacts` as the list has them, null while it is read; `open`: an editor is open. */
export function useKeptEdits(workspaceId: string | null, contacts: readonly Contact[] | null, open: boolean): KeptEdits {
  const client = useClient();
  const [state, setState] = useState<KeptEdits>({ waiting: new Set(), erased: false });

  useEffect(() => setState((before) => (before.erased || before.waiting.size > 0 ? { waiting: new Set(), erased: false } : before)), [workspaceId]);
  useEffect(() => {
    if (open) setState((before) => (before.erased ? { ...before, erased: false } : before));
  }, [open]);

  useEffect(() => {
    const person = personNow();
    if (workspaceId === null || typeof person !== 'string' || contacts === null || open) return undefined;
    let live = true;
    void Promise.all(
      keptRecords(person, workspaceId, 'contacts.edit').map(async ({ id, name }): Promise<string | 'erased' | null> => {
        const { body } = await client.call('get_contact', { workspaceId, contactId: id });
        if (isErr(body)) {
          // Only a named «not there» lets go; a read that failed says nothing about the contact.
          if (body.error !== 'not_found') return id;
          dropKept(name);
          return null;
        }
        if (body.erased === true) {
          dropKept(name);
          return 'erased';
        }
        const stayed = (body.contact as { id?: string } | undefined)?.id ?? id;
        // One that has a change of its own keeps it; this one waits until that is saved or let go.
        if (stayed !== id && live) moveKept(name, keptName(person, workspaceId, `contacts.edit/${stayed}`));
        return stayed;
      }),
    ).then((found) => {
      if (!live) return;
      const waiting = new Set(found.filter((one): one is string => one !== null && one !== 'erased'));
      setState((before) => {
        const erased = before.erased || found.includes('erased');
        // Nothing new: the list is not drawn once more.
        const same = erased === before.erased && waiting.size === before.waiting.size && [...waiting].every((id) => before.waiting.has(id));
        return same ? before : { waiting, erased };
      });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, contacts, open]);

  return state;
}
