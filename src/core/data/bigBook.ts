/**
 * What a backup and an export read and write, piece by piece, so the size of a book is bounded by the disk alone.
 *
 * Three ceilings stood in the way (31.12.2026). V8 holds no string over about 512 MB, and a table's rows were put into
 * one string for its checksum, so a book with about 385 MB of receipts could be neither backed up nor exported. Node
 * reads no file over 2 GB in one piece, and SQLite takes no image over 2 GB from memory. Nothing here holds more than
 * one row, or one piece of a file, at a time. THE BYTES AND THE CHECKSUMS ARE THOSE OF BEFORE: every backup ever made
 * is held to them (`test/data/big-book.test.mjs` compares with the old text).
 */
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, writeFileSync } from 'node:fs';

export type Row = Record<string, unknown>;

/** How much is held at a time. A test makes it small. */
export const BIG_BOOK = { pieceBytes: 4 * 1024 * 1024 };

/** Text that is hashed, and written to a file when there is one, without ever being one string. */
export class TextSink {
  private readonly hash = createHash('sha256');
  private pending = '';
  bytes = 0;

  /** `fd`: an open file the text also goes to; the caller closes it. */
  constructor(private readonly fd?: number) {}

  /** `text` never ends in half a character: every piece is a whole token of JSON. */
  add(text: string): void {
    this.pending += text;
    if (this.pending.length >= BIG_BOOK.pieceBytes) this.flush();
  }

  /** One cell as JSON; bytes as `{"$b64":"..."}`. */
  addValue(v: unknown): void {
    if (!Buffer.isBuffer(v)) return this.add(JSON.stringify(v));
    this.add('{"$b64":"');
    // Whole groups of three bytes, so the pieces read as the one text.
    const step = Math.max(3, BIG_BOOK.pieceBytes - (BIG_BOOK.pieceBytes % 3));
    for (let at = 0; at < v.length; at += step) this.add(v.toString('base64', at, Math.min(at + step, v.length)));
    this.add('"}');
  }

  /** One row as a JSON object with its cells in the order of `keys`. */
  addRow(row: Row, keys: readonly string[]): void {
    this.add('{');
    keys.forEach((key, i) => {
      this.add(`${i === 0 ? '' : ','}${JSON.stringify(key)}:`);
      this.addValue(row[key]);
    });
    this.add('}');
  }

  digest(): string {
    this.flush();
    return this.hash.digest('hex');
  }

  private flush(): void {
    if (this.pending === '') return;
    const piece = Buffer.from(this.pending, 'utf8');
    this.pending = '';
    this.bytes += piece.length;
    this.hash.update(piece);
    if (this.fd !== undefined) writeFileSync(this.fd, piece); // on an open file: goes on where the last piece ended
  }
}

/** The checksum of a table's rows in the manifest: the sha256 of the JSON list of them, the cells of a row by name. */
export class RowsChecksum {
  private readonly sink = new TextSink();
  rowCount = 0;

  add(row: Row): void {
    this.sink.add(this.rowCount === 0 ? '[' : ',');
    this.sink.addRow(row, Object.keys(row).sort());
    this.rowCount += 1;
  }

  done(): { rowCount: number; sha256: string } {
    this.sink.add(this.rowCount === 0 ? '[]' : ']');
    return { rowCount: this.rowCount, sha256: this.sink.digest() };
  }
}

/** The sha256 of a file of any size. */
export function sha256OfFile(path: string): string {
  const fd = openSync(path, 'r');
  try {
    const hash = createHash('sha256');
    const piece = Buffer.allocUnsafe(BIG_BOOK.pieceBytes);
    for (let n = readSync(fd, piece, 0, piece.length, null); n > 0; n = readSync(fd, piece, 0, piece.length, null)) hash.update(piece.subarray(0, n));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}
