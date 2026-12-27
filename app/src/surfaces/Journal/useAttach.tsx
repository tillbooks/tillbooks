/**
 * A receipt onto a booking: `files_upload` files the bytes, `files_link` says what they evidence. A receipt that is
 * already booked elsewhere is linked only with the person's reason (N02 R1), asked in the shared dialog.
 */
import { useCallback, useState, type ReactNode } from 'react';

import { useBookAgain } from '../../components/BookAgain';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, editCapabilityForKind, useCapabilities } from '../../lib/capabilities';
import { readFileAsUpload } from '../Files/model';

export interface Attach {
  /** The seat may file a receipt and tie it to a booking. */
  readonly can: boolean;
  readonly attach: (entryId: string, file: File) => Promise<void>;
  readonly error: Err | null;
  readonly clear: () => void;
  readonly dialog: ReactNode;
}

export function useAttach(workspaceId: string | null, onDone: (entryId: string) => void): Attach {
  const client = useClient();
  const { can } = useCapabilities();
  const { ask, dialog } = useBookAgain();
  const [error, setError] = useState<Err | null>(null);
  const attach = useCallback(
    async (entryId: string, picked: File) => {
      if (workspaceId === null) return;
      setError(null);
      const payload = await readFileAsUpload(picked);
      const uploaded = await client.call('files_upload', { workspaceId, ...payload, title: payload.filename, idempotencyKey: crypto.randomUUID() });
      if (isErr(uploaded.body)) {
        setError(uploaded.body);
        return;
      }
      const fileId = (uploaded.body as unknown as { file: { id: string } }).file.id;
      const idempotencyKey = crypto.randomUUID();
      const link = (confirmation: Record<string, unknown> = {}) => client.call('files_link', { workspaceId, fileId, entityKind: 'journal_entry', entityId: entryId, idempotencyKey, ...confirmation });
      const linked = await link();
      if (!isErr(linked.body)) {
        onDone(entryId);
        return;
      }
      const asked = ask(linked.body, async (confirmation) => {
        const again = await link({ ...confirmation });
        if (isErr(again.body)) return again.body;
        onDone(entryId);
        return null;
      }, 'attach');
      if (!asked) setError(linked.body);
    },
    [ask, client, onDone, workspaceId],
  );
  return { can: can(CAP.manageFiles) && can(editCapabilityForKind('journal_entry')), attach, error, clear: useCallback(() => setError(null), []), dialog };
}
