/**
 * zip.ts: the integrity check the decrypted BTD order data must pass before the wire hands it over
 * (A36 D-A36.4: "whose plaintext must inflate and pass the ZIP CRC checks").
 *
 * WHY IN THE WIRE. `OrderData` is the one value EBICS does not sign. Its authenticity rests on the
 * transaction key from the verified `DataEncryptionInfo`, and AES-CBC carries no MAC, so altered
 * ciphertext is DETECTED rather than proven absent: by the zlib checksum on inflation, and here by the
 * container's own structure and CRC-32 values. A container that fails is an `untrusted_response`:
 * nothing is handed to the core, so nothing is persisted and no receipt is sent.
 *
 * WHAT IS READ. The authoritative member list and sizes come from the CENTRAL DIRECTORY (reached from
 * the end-of-central-directory record), never from walking local headers: a member written with a
 * data descriptor (general-purpose flag bit 3) carries zero sizes in its local header, and the old
 * core reader stopped there silently, dropping every later member. For each member: the local header
 * must agree with the central record (name, and CRC and sizes when no descriptor is used), the data
 * must lie inside the file without overlapping another member, the method must be STORED (0) or
 * DEFLATE (8), and the inflated bytes must have exactly the declared size and CRC-32. Encrypted
 * members (in the central record OR the local header), multi-disk archives and ZIP64 are refused: a
 * bank's statement container is none of these.
 *
 * MEMBER NAMES (critic W6). The core stores members by hash and never uses a name as a path, but a
 * name is still refused here unless it is a clean relative path: valid UTF-8 without control
 * characters, no backslash, no leading `/`, no drive letter, no empty, `.` or `..` segment (a trailing
 * `/` only on a folder entry of size zero), and no two members with the same name, compared without
 * case (a case-insensitive file system would fold them into one). A statement container is a handful of
 * flat `camt.053_<IBAN>_<n>.xml` members, so none of this refuses a genuine one.
 *
 * The wire only CHECKS the container; it returns the container bytes unchanged. The core persists the
 * container as the original record and unpacks the members itself.
 */

import { inflateRawSync } from 'node:zlib';

/** Refuse a container that inflates beyond this in total (a statement container is kilobytes). */
const MAX_TOTAL_INFLATED = 256 * 1024 * 1024;

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_DESCRIPTOR = 0x08074b50;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE 802.3), as ZIP uses it. */
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) c = (CRC_TABLE[(c ^ (data[i] as number)) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipMemberInfo {
  name: string;
  size: number;
  crc32: number;
}

export type ZipCheck = { ok: true; members: ZipMemberInfo[] } | { ok: false; message: string };

class ZipDefect extends Error {}

/** General-purpose flag bits that mean encryption: bit 0 (encrypted), bit 6 (strong encryption). */
const ENCRYPTION_FLAGS = 0x0001 | 0x0040;

const NAME_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The member name as a clean relative path, or a ZipDefect (see the header). */
function memberName(nameBytes: Buffer, size: number, n: number): string {
  let name: string;
  try {
    name = NAME_DECODER.decode(nameBytes);
  } catch {
    throw new ZipDefect(`member ${n}: the member name is not UTF-8`);
  }
  const bad = (why: string): ZipDefect => new ZipDefect(`member ${n}: the member name ${JSON.stringify(name)} ${why}`);
  if (name.length === 0) throw bad('is empty');
  if (/[\u0000-\u001f\u007f]/.test(name)) throw bad('holds a control character');
  if (name.includes('\\')) throw bad('holds a backslash');
  if (name.startsWith('/')) throw bad('is absolute');
  if (/^[A-Za-z]:/.test(name)) throw bad('starts with a drive letter');
  const folder = name.endsWith('/');
  if (folder && size !== 0) throw bad('is a folder entry with data');
  const segments = (folder ? name.slice(0, -1) : name).split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') throw bad('has an empty, "." or ".." segment');
  }
  return name;
}

function need(cond: boolean, message: string): asserts cond {
  if (!cond) throw new ZipDefect(message);
}

function findEndOfCentralDirectory(buf: Buffer): number {
  // The EOCD is 22 bytes plus a comment of up to 65535 bytes, at the very end of the file.
  const lowest = Math.max(0, buf.length - 22 - 0xffff);
  for (let off = buf.length - 22; off >= lowest; off -= 1) {
    if (buf.readUInt32LE(off) !== SIG_EOCD) continue;
    const commentLength = buf.readUInt16LE(off + 20);
    if (off + 22 + commentLength === buf.length) return off;
  }
  throw new ZipDefect('no end-of-central-directory record');
}

/** Check a ZIP container end to end. Never throws. */
export function checkZipContainer(input: Uint8Array): ZipCheck {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  try {
    need(buf.length >= 22, 'too short to be a ZIP container');
    need(buf.readUInt32LE(0) === SIG_LOCAL, 'no local file header at the start');
    const eocd = findEndOfCentralDirectory(buf);
    const diskNumber = buf.readUInt16LE(eocd + 4);
    const cdDisk = buf.readUInt16LE(eocd + 6);
    const entriesOnDisk = buf.readUInt16LE(eocd + 8);
    const entries = buf.readUInt16LE(eocd + 10);
    const cdSize = buf.readUInt32LE(eocd + 12);
    const cdOffset = buf.readUInt32LE(eocd + 16);
    need(diskNumber === 0 && cdDisk === 0 && entriesOnDisk === entries, 'multi-disk archives are refused');
    need(entries !== 0xffff && cdSize !== 0xffffffff && cdOffset !== 0xffffffff, 'ZIP64 is refused');
    need(entries >= 1, 'an empty container');
    need(cdOffset + cdSize === eocd, 'the central directory does not end where the end record starts');

    const members: ZipMemberInfo[] = [];
    const seenNames = new Set<string>();
    const ranges: Array<[number, number]> = [];
    let totalInflated = 0;
    let p = cdOffset;
    for (let n = 0; n < entries; n += 1) {
      need(p + 46 <= eocd && buf.readUInt32LE(p) === SIG_CENTRAL, `central record ${n + 1} is missing`);
      const flags = buf.readUInt16LE(p + 8);
      const method = buf.readUInt16LE(p + 10);
      const crc = buf.readUInt32LE(p + 16);
      const compressedSize = buf.readUInt32LE(p + 20);
      const size = buf.readUInt32LE(p + 24);
      const nameLength = buf.readUInt16LE(p + 28);
      const extraLength = buf.readUInt16LE(p + 30);
      const commentLength = buf.readUInt16LE(p + 32);
      const localOffset = buf.readUInt32LE(p + 42);
      const recordEnd = p + 46 + nameLength + extraLength + commentLength;
      need(recordEnd <= eocd, `central record ${n + 1} overruns the directory`);
      const nameBytes = buf.subarray(p + 46, p + 46 + nameLength);
      need((flags & ENCRYPTION_FLAGS) === 0, 'an encrypted member');
      need(method === 0 || method === 8, `compression method ${method} is refused`);
      need(nameLength > 0 && !nameBytes.includes(0), 'a member without a usable name');
      const name = memberName(nameBytes, size, n + 1);
      const folded = name.toLowerCase();
      need(!seenNames.has(folded), `member ${n + 1}: duplicate member name ${JSON.stringify(name)}`);
      seenNames.add(folded);
      need(compressedSize !== 0xffffffff && size !== 0xffffffff && localOffset !== 0xffffffff, 'ZIP64 is refused');

      need(localOffset + 30 <= cdOffset && buf.readUInt32LE(localOffset) === SIG_LOCAL, `member ${n + 1}: no local header`);
      const localFlags = buf.readUInt16LE(localOffset + 6);
      // The central record said "not encrypted"; a local header that disagrees is refused, whichever
      // of the two a later reader would believe.
      need((localFlags & ENCRYPTION_FLAGS) === 0, `member ${n + 1}: an encrypted member (the local header disagrees with the central record)`);
      const localMethod = buf.readUInt16LE(localOffset + 8);
      const localNameLength = buf.readUInt16LE(localOffset + 26);
      const localExtraLength = buf.readUInt16LE(localOffset + 28);
      need(localMethod === method, `member ${n + 1}: local and central methods differ`);
      need(buf.subarray(localOffset + 30, localOffset + 30 + localNameLength).equals(nameBytes), `member ${n + 1}: local and central names differ`);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const dataEnd = dataStart + compressedSize;
      need(dataEnd <= cdOffset, `member ${n + 1}: data overruns the central directory`);
      const usesDescriptor = (localFlags & 0x0008) !== 0;
      let rangeEnd = dataEnd;
      if (!usesDescriptor) {
        need(
          buf.readUInt32LE(localOffset + 14) === crc &&
            buf.readUInt32LE(localOffset + 18) === compressedSize &&
            buf.readUInt32LE(localOffset + 22) === size,
          `member ${n + 1}: local header and central record disagree`,
        );
      } else {
        // Data descriptor: [signature] crc32 compressedSize size, right after the data.
        let d = dataEnd;
        need(d + 12 <= cdOffset, `member ${n + 1}: data descriptor missing`);
        if (buf.readUInt32LE(d) === SIG_DESCRIPTOR && d + 16 <= cdOffset) d += 4;
        need(
          buf.readUInt32LE(d) === crc && buf.readUInt32LE(d + 4) === compressedSize && buf.readUInt32LE(d + 8) === size,
          `member ${n + 1}: data descriptor and central record disagree`,
        );
        rangeEnd = d + 12;
      }
      ranges.push([localOffset, rangeEnd]);

      const compressed = buf.subarray(dataStart, dataEnd);
      totalInflated += size;
      need(totalInflated <= MAX_TOTAL_INFLATED, 'the container inflates beyond the size limit');
      let data: Buffer;
      if (method === 0) {
        need(compressedSize === size, `member ${n + 1}: a stored member whose sizes differ`);
        data = Buffer.from(compressed);
      } else {
        try {
          data = inflateRawSync(compressed, { maxOutputLength: Math.max(size, 1) });
        } catch {
          throw new ZipDefect(`member ${n + 1}: does not inflate`);
        }
      }
      need(data.length === size, `member ${n + 1}: inflated size differs from the declared size`);
      need(crc32(data) === crc, `member ${n + 1}: CRC-32 mismatch`);
      members.push({ name, size, crc32: crc });
      p = recordEnd;
    }
    need(p === eocd, 'the central directory holds more than its declared entries');
    ranges.sort((a, b) => a[0] - b[0]);
    for (let k = 1; k < ranges.length; k += 1) {
      need((ranges[k] as [number, number])[0] >= (ranges[k - 1] as [number, number])[1], 'members overlap');
    }
    return { ok: true, members };
  } catch (err) {
    if (err instanceof ZipDefect) return { ok: false, message: err.message };
    return { ok: false, message: `unreadable container: ${err instanceof Error ? err.message : String(err)}` };
  }
}
