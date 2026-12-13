/**
 * Minimal ZIP container builder for test fixtures: the bank packs camt.053 files into a ZIP container
 * as the BTD order data. Real ZIP structure (local headers, central directory, end record), with the
 * options a bank's writer may use: DEFLATE members and members written with a data descriptor
 * (general-purpose flag bit 3: zero CRC and sizes in the local header, the real values after the
 * data), the case the old core reader silently stopped at (A36 section 4.3 step 3).
 */

import { deflateRawSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * entries: Array<{ name: string, data: Buffer }> -> a valid ZIP file Buffer.
 * opts: { deflate?: boolean, dataDescriptor?: boolean, descriptorSignature?: boolean (default true) }
 */
export function buildZip(entries, opts = {}) {
  const deflate = opts.deflate === true;
  const descriptor = opts.dataDescriptor === true;
  const descriptorSignature = opts.descriptorSignature !== false;
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const body = deflate ? deflateRawSync(data) : Buffer.from(data);
    const method = deflate ? 8 : 0;
    const flags = descriptor ? 0x0008 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // time
    local.writeUInt16LE(0x2521, 12); // date (an arbitrary fixed day)
    local.writeUInt32LE(descriptor ? 0 : crc, 14);
    local.writeUInt32LE(descriptor ? 0 : body.length, 18);
    local.writeUInt32LE(descriptor ? 0 : data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const parts = [local, nameBuf, body];
    if (descriptor) {
      const d = Buffer.alloc(descriptorSignature ? 16 : 12);
      let p = 0;
      if (descriptorSignature) {
        d.writeUInt32LE(0x08074b50, 0);
        p = 4;
      }
      d.writeUInt32LE(crc, p);
      d.writeUInt32LE(body.length, p + 4);
      d.writeUInt32LE(data.length, p + 8);
      parts.push(d);
    }
    locals.push(...parts);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x2521, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += parts.reduce((n, b) => n + b.length, 0);
  }
  const centralBytes = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBytes.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBytes, eocd]);
}
