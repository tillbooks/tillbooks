/**
 * D271: what the receipt column's preview shows for one bank line: the receipts linked to it now (`files_list_linked`,
 * the same read the open line's facts use), the files a pending Vorschlag attaches on confirming (its `attach`, named
 * from the line's candidate receipts where they are among them), or, with none of either, the fitting receipt found
 * (`belegCandidates`). The files are drawn by the shared `BelegPreview`, one at a time, as on Journal and Pendenzen.
 */
import { BelegPreview, type BelegPreviewFile } from '../../components/BelegPreview';
import type { BankInboxLine } from './model';
import { useLinkedFiles } from './InlineStrip';

/** The files the preview shows, in this order: attached, coming with the Vorschlag, else the candidate's. */
export function peekFilesOf(line: BankInboxLine, attached: readonly BelegPreviewFile[], coming: readonly string[]): BelegPreviewFile[] {
  const named = new Map<string, string>();
  for (const g of line.belegCandidates ?? []) for (const f of g.files) named.set(f.fileId, f.filename ?? '');
  const out: BelegPreviewFile[] = [...attached];
  for (const id of coming) if (!out.some((f) => f.fileId === id)) out.push({ fileId: id, filename: named.get(id) ?? '' });
  if (out.length === 0) for (const f of line.belegCandidates?.[0]?.files ?? []) out.push({ fileId: f.fileId, filename: f.filename ?? '' });
  return out;
}

export function LineReceiptPeek({ workspaceId, line, coming }: { workspaceId: string; line: BankInboxLine; coming: readonly string[] }) {
  const attached = useLinkedFiles(workspaceId, line);
  // While the linked files load, nothing is drawn yet (the head above already says how many there are).
  if (attached === null) return null;
  const files = peekFilesOf(line, attached, coming);
  if (files.length === 0) return null;
  return <BelegPreview workspaceId={workspaceId} files={files} compact />;
}
