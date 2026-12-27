/**
 * Handing TILL a file somebody brings along: one upload, whatever its size (G09, G18 US-G18.4). A small file goes in one
 * call, a larger one in bounded pieces whose sha256 the engine checks. Shared by the Datenübernahme and the first start.
 */
import { isErr, type TillClient } from './client';

/** The single-call upload bound (E00 MAX_FILE_BYTES). A larger file goes through the G18 chunk lane. */
const SINGLE_CALL_MAX_BYTES = 25 * 1024 * 1024;
/** Each chunk is within the single-call bound; 8 MiB keeps the base64 payload comfortably under it. */
const CHUNK_BYTES = 8 * 1024 * 1024;

export interface SourceFile {
  fileId: string;
  filename: string;
}
export type SourceUpload = { ok: true; file: SourceFile } | { ok: false; reason: 'tooLarge' | 'integrity' | 'generic' };

const key = (): string => crypto.randomUUID();

/** Hex sha256 of an ArrayBuffer, via the platform SubtleCrypto (no dependency). */
async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Base64 of a byte slice, chunked so a large slice does not overflow the argument stack. */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + step, bytes.length)));
  return btoa(binary);
}

/** Read a selected File as base64, without the data-URL prefix. */
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('read_failed'));
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

async function uploadInPieces(client: TillClient, workspaceId: string, file: File, onProgress: (percent: number) => void): Promise<SourceUpload> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const begin = (
    await client.call('files_upload_begin', {
      workspaceId,
      name: file.name,
      mediaType: file.type || 'text/csv',
      sizeBytes: bytes.byteLength,
      intent: 'migration_source',
      idempotencyKey: key(),
    })
  ).body;
  if (isErr(begin)) return { ok: false, reason: begin.error === 'file_too_large' ? 'tooLarge' : 'generic' };
  const uploadId = begin.uploadId as string;
  const total = Math.max(1, Math.ceil(bytes.byteLength / CHUNK_BYTES));
  for (let seq = 0; seq < total; seq += 1) {
    const slice = bytes.subarray(seq * CHUNK_BYTES, Math.min((seq + 1) * CHUNK_BYTES, bytes.byteLength));
    const chunk = (await client.call('files_upload_chunk', { workspaceId, uploadId, seq, contentBase64: bytesToBase64(slice), idempotencyKey: key() })).body;
    if (isErr(chunk)) return { ok: false, reason: 'generic' };
    onProgress(Math.round(((seq + 1) / total) * 100));
  }
  const commit = (await client.call('files_upload_commit', { workspaceId, uploadId, sha256: await sha256Hex(buf), idempotencyKey: key() })).body;
  if (isErr(commit)) return { ok: false, reason: commit.error === 'source_integrity_mismatch' ? 'integrity' : 'generic' };
  onProgress(100);
  return { ok: true, file: { fileId: (commit.file as { id: string } | undefined)?.id ?? (commit.fileId as string), filename: file.name } };
}

/** Upload one file; `onProgress` speaks only for a file that goes in pieces. */
export async function uploadSourceFile(client: TillClient, workspaceId: string, file: File, onProgress: (percent: number) => void = () => {}): Promise<SourceUpload> {
  if (file.size > SINGLE_CALL_MAX_BYTES) {
    onProgress(0);
    return uploadInPieces(client, workspaceId, file, onProgress);
  }
  const up = (
    await client.call('files_upload', { workspaceId, contentBase64: await fileToBase64(file), filename: file.name, mime: file.type || 'text/csv', idempotencyKey: key() })
  ).body;
  if (isErr(up)) return { ok: false, reason: up.error === 'file_too_large' ? 'tooLarge' : 'generic' };
  return { ok: true, file: { fileId: (up.file as { id: string } | undefined)?.id ?? (up.fileId as string), filename: file.name } };
}
