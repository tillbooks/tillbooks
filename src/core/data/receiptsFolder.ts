/**
 * The receipts of a period in one folder a person can read without TILL (spec G04 item 21, dateien-5): for the auditor, the
 * trustee or the tax office. Each file carries the day, the number and the supplier of its booking in its name, and a list
 * beside them names every booking of the period with its file, or with what stands in its place.
 *
 * ONE LINE PER BOOKING AND FILE, and a booking without a receipt has its line too: a folder that silently leaves those out
 * would look complete. What counts as a receipt is `entryReceipts.ts`, the one answer the journal gives.
 *
 * RIGHTS. The bookings come from the journal's own read and each file through `getFileContent`, so what this seat may not
 * read (a payer's name, a personnel file, the record of an erased contact) stays out here as it does there, and the list says
 * that a file was left out and why. Nothing in the book changes.
 */

import { normalizeText } from '../text/normalize.js';
import { lstatSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { err, ok } from '../result.js';
import { receiptEvidenceOf, receiptFilesOf } from '../files/entryReceipts.js';
import type { ReceiptStands } from '../files/entryReceipts.js';
import { getFileContent } from '../files/index.js';
import { makeUnfinished } from './bookScratch.js';
import { answerMemoRefusal, successOnly } from './portability.js';
import { listJournal } from '../ledger/reads.js';
import { getSetting } from '../settings/index.js';
import { fsyncDirectory, fsyncTree, makeDirectoryDurably } from '../store/sqlite-store.js';
import { bookToday } from '../time/day.js';
import { csvCell } from '../time/io.js';

export const RECEIPT_NAMES = ['day_number_partner', 'number_day_partner', 'partner_day_number'] as const;
type ReceiptNames = (typeof RECEIPT_NAMES)[number];
export const RECEIPT_NAMES_SETTING = 'files.receipts_folder_names';
export const RECEIPT_LOCALES = ['de-CH', 'en'] as const;

const WORDS = {
  'de-CH': {
    folder: 'Belege', list: 'Liste', head: ['Datum', 'Nummer', 'Text', 'Partner', 'Betrag', 'Währung', 'Datei', 'Bemerkung'],
    document: 'eigenes Dokument', statement: 'Kontoauszug', reversal: 'Storno', none: 'ohne Beleg', left: 'nicht im Ordner',
  },
  en: {
    folder: 'Receipts', list: 'List', head: ['Date', 'Number', 'Text', 'Partner', 'Amount', 'Currency', 'File', 'Note'],
    document: 'own document', statement: 'bank statement', reversal: 'reversal', none: 'no receipt', left: 'not in the folder',
  },
} as const;

const EXTENSIONS: Readonly<Record<string, string>> = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'application/xml': 'xml', 'text/xml': 'xml', 'text/plain': 'txt' };

/** A part of a file name every system takes: no separators, no control characters, no dots at the ends, 
 * not too long, counted in bytes too, because that is how a file system counts. */
function part(raw: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const clean = normalizeText(raw, 'NFC').replace(/[\\/:*?"<>|_\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim();
  let kept = '';
  for (const c of [...clean].slice(0, max)) {
    if (Buffer.byteLength(kept + c) > 2 * max) break;
    kept += c;
  }
  return kept.replace(/^[.\s]+|(?<![.\s])[.\s]+$/g, '');
}

/** Whether anything has that name, also a link that leads nowhere. */
const isTaken = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function extensionOf(filename: string | null, mime: string): string {
  const own = /\.([A-Za-z0-9]{1,8})$/.exec(filename ?? '')?.[1];
  return (own ?? EXTENSIONS[mime] ?? 'bin').toLowerCase();
}

const REAL_DAY = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
const amount = (minor: number): string => `${minor < 0 ? '-' : ''}${Math.floor(Math.abs(minor) / 100)}.${String(Math.abs(minor) % 100).padStart(2, '0')}`;

export interface ReceiptsFolderInput {
  from?: unknown;
  to?: unknown;
  locale?: unknown;
}

/** The verb: once per key. Read in a deferred transaction, so a year of files does not hold up another process's bookings. */
export function exportReceipts(ctx: WorkspaceContext, input: ReceiptsFolderInput & { idempotencyKey?: unknown }, baseDir: string): Result {
  const key = input.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const { name } = ctx.store.db.prepare('SELECT name FROM workspace WHERE id = ?').get(ctx.workspaceId) as { name: string };
  let made: string | undefined;
  const make = successOnly(() => {
    const r = receiptsFolder(ctx, input, baseDir, name);
    if (r.ok) made = r.artifactRef as string;
    return r;
  });
  try {
    return answerMemoRefusal(() => ctx.store.snapshotTx(() => ctx.store.rememberIdempotent(ctx.workspaceId, key, 'receipts_export', make)));
  } catch (e) {
    // The key was not kept (another process committed meanwhile): the retry makes the folder, so this one goes.
    if (made !== undefined) rmSync(made, { recursive: true, force: true });
    throw e;
  }
}

function receiptsFolder(ctx: WorkspaceContext, input: ReceiptsFolderInput, baseDir: string, companyName: string): Result {
  if (!REAL_DAY(input.from)) return err('invalid_input', { field: 'from' });
  if (!REAL_DAY(input.to) || input.to < input.from) return err('invalid_input', { field: 'to' });
  if (input.locale !== undefined && !RECEIPT_LOCALES.includes(input.locale as 'en')) return err('invalid_input', { field: 'locale', allowed: [...RECEIPT_LOCALES] });
  const { from, to } = input;
  const words = WORDS[(input.locale ?? 'de-CH') as keyof typeof WORDS];
  const order = getSetting<ReceiptNames>(ctx, RECEIPT_NAMES_SETTING);

  const journal = listJournal(ctx, { from, to, facts: true });
  if (!journal.ok) return journal;
  const entries = journal.entries
    .filter((e) => e.status !== 'draft')
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  const ids = entries.map((e) => e.id);
  const filesOf = receiptFilesOf(ctx, ids);
  const evidence = receiptEvidenceOf(ctx, ids);

  let tmp: string;
  const root = join(baseDir, 'receipts');
  try {
    makeDirectoryDurably(root);
    tmp = makeUnfinished(root);
  } catch (e) {
    return err('export_destination_unwritable', { message: e instanceof Error ? e.message : String(e) });
  }
  try {
    const rows: string[][] = [];
    /** A file is written once, under its first booking; its other bookings name the same file. */
    const written = new Map<string, { name: string | null; reason: string | null }>();
    const used = new Set<string>([`${words.list.toLowerCase()}.csv`]);
    const leftOut: { fileId: string; entryId: string; reason: string }[] = [];
    const count = { bookings: entries.length, files: 0, withoutReceipt: 0 };

    for (const e of entries) {
      const partner = part(e.partner ?? '', 40);
      const number = part(e.number ?? '', 30);
      const pieces: Record<ReceiptNames, string[]> = { day_number_partner: [e.date, number, partner], number_day_partner: [number, e.date, partner], partner_day_number: [partner, e.date, number] };
      const stem = pieces[order].filter((p) => p !== '').join('_');
      const base = [e.date, e.number ?? '', e.description ?? '', e.partner ?? '', amount(e.baseTotal ?? e.total), e.baseCurrency ?? e.currency ?? ''];
      const files = filesOf.get(e.id) ?? [];
      if (files.length === 0) {
        const stands: ReceiptStands = evidence.get(e.id)?.stands ?? null;
        if (stands === null) count.withoutReceipt += 1;
        rows.push([...base, '', stands === null || stands === 'file' ? words.none : words[stands]]);
        continue;
      }
      for (const fileId of files) {
        let known = written.get(fileId);
        if (known === undefined) {
          const read = getFileContent(ctx, { fileId });
          if (!read.ok) {
            known = { name: null, reason: read.error };
            leftOut.push({ fileId, entryId: e.id, reason: read.error });
          } else {
            const file = read as unknown as { filename: string | null; mime: string; contentBase64: string };
            const ext = extensionOf(file.filename, file.mime);
            let name = `${stem}.${ext}`;
            for (let n = 2; used.has(name.toLowerCase()); n += 1) name = `${stem}_${n}.${ext}`;
            used.add(name.toLowerCase());
            writeFileSync(join(tmp, name), Buffer.from(file.contentBase64, 'base64'));
            count.files += 1;
            known = { name, reason: null };
          }
          written.set(fileId, known);
        }
        rows.push([...base, known.name ?? '', known.reason === null ? '' : `${words.left}: ${known.reason}`]);
      }
    }
    const list = `${words.list}.csv`;
    writeFileSync(join(tmp, list), `\ufeff${[[...words.head], ...rows].map((r) => r.map(csvCell).join(';')).join('\r\n')}\r\n`);

    const span = from.endsWith('-01-01') && to === `${from.slice(0, 4)}-12-31` ? from.slice(0, 4) : `${from}_${to}`;
    const wanted = [words.folder, part(companyName, 60), span, bookToday(ctx)].filter((p) => p !== '').join(' ');
    let folder = join(root, wanted);
    for (let n = 2; isTaken(folder); n += 1) folder = join(root, `${wanted} (${n})`);
    fsyncTree(tmp);
    renameSync(tmp, folder);
    fsyncDirectory(root);
    return ok({ artifactRef: folder, list, from, to, ...count, leftOut });
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && ['EACCES', 'ENOSPC', 'EROFS', 'ENOENT', 'EPERM', 'ENAMETOOLONG'].includes(code)) return err('export_destination_unwritable', { message: (e as Error).message });
    throw e;
  }
}
