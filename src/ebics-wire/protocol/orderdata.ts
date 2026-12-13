/**
 * orderdata.ts: the order-data pipeline of the download-only wire (design R3, decision D-2).
 *
 *   DOWNLOAD (BTD, HPB): base64-decode each segment, concatenate THEN decrypt (AES-128-CBC with the
 *   transaction key from the VERIFIED DataEncryptionInfo) THEN inflate (zlib, whose checksum is the
 *   first integrity check on the unsigned OrderData).
 *   UNSECURED (INI, HIA): compress + base64 only, never encrypted.
 * The upload direction (compress, encrypt, segment) was cut with BTU (A36 D-A36.11). The ZIP
 * container inside a BTD download is a separate inner layer, checked by zip.ts and unpacked by the core.
 *
 * Segments: `OrderData` is xs:base64Binary, so every segment is a complete base64 value on its own.
 * Each is decoded strictly and the octets are concatenated (correct whether the bank segmented the
 * ciphertext or its base64 text on a 4-character boundary).
 *
 * Cipher profile (MUST-CONFIRM R4): AES-128-CBC, zero IV; the unpadder reads the last byte, accepting
 * ANSI X9.23 and PKCS#7 writers.
 */

import { createDecipheriv } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';

const ZERO_IV = Buffer.alloc(16);
const BLOCK = 16;
/** Refuse order data that inflates beyond this (a statement container is kilobytes). */
const MAX_INFLATED = 256 * 1024 * 1024;

function unpad(buf: Buffer): Buffer {
  const padLen = buf[buf.length - 1] as number;
  if (buf.length === 0 || padLen < 1 || padLen > BLOCK || padLen > buf.length) {
    throw new Error('orderdata: invalid padding after decrypt (wrong key or corrupt data)');
  }
  return buf.subarray(0, buf.length - padLen);
}

/**
 * decrypt THEN inflate (download direction). Throws on any integrity failure, and when the plaintext
 * would inflate beyond `maxInflated` (default 256 MiB; HPB order data passes 1 MiB).
 */
export function unpackOrderData(cipherBytes: Uint8Array, transactionKey: Uint8Array, maxInflated: number = MAX_INFLATED): Buffer {
  if (transactionKey.length !== 16) throw new Error('orderdata: the transaction key is not 16 bytes');
  const decipher = createDecipheriv('aes-128-cbc', transactionKey, ZERO_IV);
  decipher.setAutoPadding(false);
  return inflateSync(unpad(Buffer.concat([decipher.update(cipherBytes), decipher.final()])), { maxOutputLength: Math.min(maxInflated, MAX_INFLATED) });
}

/** Unsecured order data (INI/HIA): compressed + base64, NOT encrypted. */
export function packUnsecuredOrderData(plain: Uint8Array): string {
  return deflateSync(plain).toString('base64');
}

export function unpackUnsecuredOrderData(orderDataB64: string): Buffer {
  return inflateSync(Buffer.from(orderDataB64, 'base64'));
}

/** Decode the download segments (in order, all present) to the ciphertext octets. */
export function decodeSegments(segments: ReadonlyArray<string | undefined>, expected: number): Buffer {
  if (segments.length !== expected) throw new Error(`orderdata: expected ${expected} segments, have ${segments.length}`);
  const parts: Buffer[] = [];
  for (let i = 0; i < expected; i += 1) {
    const seg = segments[i];
    if (seg === undefined) throw new Error(`orderdata: segment ${i + 1} of ${expected} is missing`);
    if (seg.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(seg)) throw new Error(`orderdata: segment ${i + 1} is not base64`);
    parts.push(Buffer.from(seg, 'base64'));
  }
  return Buffer.concat(parts);
}
