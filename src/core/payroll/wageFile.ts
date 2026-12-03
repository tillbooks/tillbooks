/**
 * Q01 (D242) lo-use-file-gate (Fix) and lo-use-source-beleg: the provider's wage file as a gated record.
 *
 * Before Q01 the Studio uploaded the wage file through the plain `files_upload` (`manage_files`) and linked it
 * to nothing, so anyone with the ordinary file right could read it back, and only its hash stayed with the
 * posting. Now the file is linked to a `payroll_wage_files` record the moment TILL holds it: at upload through
 * `wage_file_upload`, or (for a file that came in the plain way) when `wage_journal_post` confirms. E00 then
 * reads it back only under the personnel right (`fileContentRefusal`, setting `payroll.wage_file_gate`), and
 * the posting names it as its Beleg (`wage_journal_post_detail.source_file_id`).
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { uploadFile, linkFile, fileLinkedTo } from '../files/index.js';
import type { InnerWriteComposite } from '../store/sqlite-store.js';

export const WAGE_FILE_ENTITY_KIND = 'payroll_wage_file';

interface StoredFileLink {
  id: string;
  sha256: string;
  entity_kind: string | null;
  entity_id: string | null;
}

/**
 * Link a stored file to a wage-file record, creating the record when the file has none. Idempotent: a file
 * already linked to its wage-file record answers that record. A file linked to any OTHER record is refused
 * (`file_linked_elsewhere`): a wage file is never someone else's Beleg. Runs inside the caller's transaction.
 */
export function ensureWageFileRecord(
  ctx: WorkspaceContext,
  fileId: string,
  innerKey: string,
  composite: InnerWriteComposite = 'wage_journal_post',
): { ok: true; wageFileId: string } | { ok: false; error: Result } {
  const file = ctx.store.db
    .prepare('SELECT id, sha256, entity_kind, entity_id FROM stored_file WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, fileId) as StoredFileLink | undefined;
  if (file === undefined) return { ok: false, error: err('not_found', { fileRef: fileId }) };
  if (file.entity_kind === WAGE_FILE_ENTITY_KIND && file.entity_id !== null) return { ok: true, wageFileId: file.entity_id };
  if (file.entity_kind !== null) {
    return { ok: false, error: err('file_linked_elsewhere', { fileRef: fileId, linkedTo: { entityKind: file.entity_kind, entityId: file.entity_id } }) };
  }
  const wageFileId = ctx.ids.next('pwf');
  ctx.store.db
    .prepare('INSERT INTO payroll_wage_files (id, workspace_id, file_id, sha256, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(wageFileId, ctx.workspaceId, file.id, file.sha256, ctx.actor, ctx.clock.now());
  const linked = ctx.store.innerWrite(composite, () =>
    linkFile(ctx, { fileId: file.id, entityKind: WAGE_FILE_ENTITY_KIND, entityId: wageFileId, idempotencyKey: innerKey }),
  );
  if (!linked.ok) return { ok: false, error: linked };
  if (!fileLinkedTo(ctx, file.id, WAGE_FILE_ENTITY_KIND, wageFileId)) {
    return { ok: false, error: err('inner_write_not_own', { composite, inner: 'files_link', fileId: file.id, entityId: wageFileId }) };
  }
  return { ok: true, wageFileId };
}

export interface WageFileUploadInput {
  contentBase64: string;
  filename?: string;
  idempotencyKey: string;
}

class WageFileAbort {
  constructor(public readonly result: Result) {}
}

/**
 * Store the provider's wage file and link it to its gated record in one transaction. Requires `hr.manage`
 * (asserted here, before any byte is stored). Idempotent on the key. Posts nothing.
 */
export function wageFileUpload(ctx: WorkspaceContext, input: WageFileUploadInput): Result {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  if (typeof input.contentBase64 !== 'string' || input.contentBase64.length === 0) return err('invalid_input', { field: 'contentBase64' });
  const manage = ctx.capabilities.assert('hr.manage');
  if (!manage.ok) return err('forbidden', { capability: 'hr.manage' });
  const run = (): Result => {
    const uploaded = ctx.store.innerWrite('wage_file_upload', () =>
      uploadFile(ctx, {
        contentBase64: input.contentBase64,
        mime: 'text/csv',
        ...(input.filename !== undefined ? { filename: input.filename, title: input.filename } : {}),
        idempotencyKey: `${input.idempotencyKey}:up`,
      }),
    );
    if (!uploaded.ok) throw new WageFileAbort(uploaded);
    const fileId = (uploaded as unknown as { file: { id: string } }).file.id;
    const rec = ensureWageFileRecord(ctx, fileId, `${input.idempotencyKey}:link`, 'wage_file_upload');
    if (!rec.ok) throw new WageFileAbort(rec.error);
    ctx.audit.record({ entityKind: WAGE_FILE_ENTITY_KIND, entityId: rec.wageFileId, action: 'upload', actor: ctx.actor, at: ctx.clock.now() });
    return ok({ fileRef: fileId, wageFileId: rec.wageFileId });
  };
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey, 'wage_file_upload', run);
  } catch (e) {
    if (e instanceof WageFileAbort) return e.result;
    throw e;
  }
}
