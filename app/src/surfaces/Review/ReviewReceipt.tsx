/**
 * The receipt beside an open entry (A25 §11): the file itself, or the place to put one. The files are the ones
 * `review_checks` counted, wherever they hang (the entry, its bank line, the invoice it posts), so the count in the row
 * and the paper here are one answer. Attaching files to the entry itself, the two calls the Files page makes; a receipt
 * already used elsewhere is asked about by the shared dialog (N02).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { BelegPreview } from '../../components/BelegPreview';
import { useBookAgain } from '../../components/BookAgain';
import { FileDrop } from '../../components/FileDrop';
import { refusalText } from '../../components/states/refusalText';
import { useT } from '../../i18n';
import { CAP, editCapabilityForKind, useCapabilities } from '../../lib/capabilities';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { readFileAsUpload } from '../Files/model';
import type { ReviewEntry } from './model';

export function useAttachReceipt(workspaceId: string | null, onAttached: () => void): { canAttach: boolean; attach: (entryId: string, file: File) => void; error: string | null; dialog: ReactNode } {
  const t = useT();
  const client = useClient();
  const { can } = useCapabilities();
  const [error, setError] = useState<string | null>(null);
  const { ask, dialog } = useBookAgain();
  // What is said about an upload belongs to the workspace it went to.
  const here = useRef(workspaceId);
  here.current = workspaceId;
  useEffect(() => setError(null), [workspaceId]);
  const run = async (entryId: string, file: File) => {
    setError(null);
    const refused = (words: string) => { if (here.current === workspaceId) setError(words); };
    const done = () => { if (here.current === workspaceId) onAttached(); };
    const payload = await readFileAsUpload(file).catch(() => null);
    if (payload === null) return refused(t('review.receipt.unreadable'));
    const uploaded = await client.call('files_upload', { workspaceId, ...payload, title: payload.filename, idempotencyKey: crypto.randomUUID() });
    if (isErr(uploaded.body)) return refused(refusalText(t, uploaded.body));
    const fileId = (uploaded.body as unknown as { file: { id: string } }).file.id;
    const key = crypto.randomUUID();
    const link = (more: Record<string, unknown> = {}) => client.call('files_link', { workspaceId, fileId, entityKind: 'journal_entry', entityId: entryId, idempotencyKey: key, ...more });
    const linked = await link();
    if (!isErr(linked.body)) return done();
    const asked = ask(linked.body, async (confirmation) => {
      const again = await link({ ...confirmation });
      if (isErr(again.body)) return again.body;
      done();
      return null;
    }, 'attach');
    if (!asked) refused(refusalText(t, linked.body));
  };
  return {
    canAttach: can(CAP.manageFiles) && can(editCapabilityForKind('journal_entry')),
    attach: (entryId, file) => void run(entryId, file),
    error,
    dialog,
  };
}

export function ReviewReceipt({ workspaceId, entry, canAttach, onAttach }: { workspaceId: string; entry: ReviewEntry; canAttach: boolean; onAttach: (file: File) => void }) {
  const t = useT();
  const { can } = useCapabilities();
  if (entry.receipt.count > 0) {
    if (!can(CAP.readMasterData) || !can(CAP.readFileContent)) return <p className="rv-quiet">{t('review.receipt.there')}</p>;
    return <BelegPreview key={entry.receipt.fileIds.join()} workspaceId={workspaceId} files={entry.receipt.fileIds.map((fileId) => ({ fileId, filename: '' }))} compact />;
  }
  if (!entry.receipt.needed) return <p className="rv-quiet">{t('review.receipt.notNeeded')}</p>;
  if (!canAttach) return <p className="rv-quiet">{t('review.reason.receipt')}</p>;
  return (
    <FileDrop
      variant="zone"
      className="rv-drop"
      label={t('review.receipt.attach')}
      onFiles={(files) => {
        const first = files[0];
        if (first !== undefined) onAttach(first);
      }}
    />
  );
}
