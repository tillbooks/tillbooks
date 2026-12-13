// The ZIP integrity check the decrypted BTD order data must pass (A36 D-A36.4 and section 4.3 step 3):
// members from the CENTRAL DIRECTORY (data descriptors included), each member's CRC-32 and size, the
// member count, and refusal of what a statement container never is (encrypted, ZIP64, overlapping).

import test from 'node:test';
import assert from 'node:assert/strict';

import { checkZipContainer, crc32 } from '../../dist/ebics-wire/protocol/zip.js';
import { buildZip, crc32 as referenceCrc32 } from './mock-bank/zip.mjs';

const files = [
  { name: 'camt.053_a.xml', data: Buffer.from('<Document>first statement</Document>') },
  { name: 'camt.053_b.xml', data: Buffer.from('<Document>second statement, a little longer</Document>'.repeat(20)) },
  { name: 'camt.053_c.xml', data: Buffer.from('<Document>third</Document>') },
];

test('CRC-32 matches the reference implementation', () => {
  for (const f of files) assert.equal(crc32(f.data), referenceCrc32(f.data));
});

test('stored, deflated and data-descriptor containers pass with every member', () => {
  for (const opts of [{}, { deflate: true }, { dataDescriptor: true }, { deflate: true, dataDescriptor: true }, { dataDescriptor: true, descriptorSignature: false }]) {
    const res = checkZipContainer(buildZip(files, opts));
    assert.equal(res.ok, true, `${JSON.stringify(opts)}: ${res.message}`);
    assert.deepEqual(res.members.map((m) => m.name), files.map((f) => f.name), `${JSON.stringify(opts)}: all three members, the old reader stopped at a descriptor`);
  }
});

function corrupt(buf, at, value) {
  const out = Buffer.from(buf);
  out[at] = value;
  return out;
}

test('a flipped data byte fails the CRC; a truncated container and a non-ZIP fail', () => {
  const zip = buildZip(files);
  const dataAt = 30 + files[0].name.length + 3;
  assert.match(checkZipContainer(corrupt(zip, dataAt, zip[dataAt] ^ 0xff)).message, /CRC-32 mismatch/);
  assert.equal(checkZipContainer(zip.subarray(0, zip.length - 10)).ok, false);
  assert.equal(checkZipContainer(Buffer.from('<Document/>')).ok, false);
  assert.equal(checkZipContainer(Buffer.alloc(0)).ok, false);
});

test('a flipped deflate byte fails to inflate or fails the CRC', () => {
  const zip = buildZip(files, { deflate: true });
  const dataAt = 30 + files[0].name.length + 2;
  const res = checkZipContainer(corrupt(zip, dataAt, zip[dataAt] ^ 0x55));
  assert.equal(res.ok, false);
});

test('local header and central record must agree; the entry count must match', () => {
  const zip = buildZip(files);
  // Local header CRC field of member 1 (offset 14).
  assert.match(checkZipContainer(corrupt(zip, 14, zip[14] ^ 1)).message, /disagree/);
  // End record: claim two entries where the directory holds three.
  const eocd = zip.length - 22;
  const fewer = Buffer.from(zip);
  fewer.writeUInt16LE(2, eocd + 8);
  fewer.writeUInt16LE(2, eocd + 10);
  assert.equal(checkZipContainer(fewer).ok, false);
});

test('encrypted members and ZIP64 markers are refused', () => {
  const zip = buildZip(files);
  const cd = zip.readUInt32LE(zip.length - 22 + 16);
  const encrypted = Buffer.from(zip);
  encrypted.writeUInt16LE(1, cd + 8);
  assert.match(checkZipContainer(encrypted).message, /encrypted/);
  const zip64 = Buffer.from(zip);
  zip64.writeUInt32LE(0xffffffff, cd + 20);
  assert.equal(checkZipContainer(zip64).ok, false);
});

test('a member hidden inside another member (overlapping ranges) is refused', () => {
  // Member a's stored data IS a complete local member b; the second central record points into it.
  // Names, sizes and CRCs all agree, so only the overlap check can refuse it.
  const b = { name: 'b.xml', data: Buffer.from('<Document>b</Document>') };
  const inner = buildZip([b]);
  const innerLocal = inner.subarray(0, inner.readUInt32LE(inner.length - 22 + 16));
  const zip = buildZip([{ name: 'a.xml', data: innerLocal }, b]);
  assert.equal(checkZipContainer(zip).ok, true, 'as built, the two members do not overlap');
  const cd = zip.readUInt32LE(zip.length - 22 + 16);
  const second = cd + 46 + 'a.xml'.length;
  const overlapping = Buffer.from(zip);
  overlapping.writeUInt32LE(30 + 'a.xml'.length, second + 42);
  assert.match(checkZipContainer(overlapping).message, /members overlap/);
});

/* ------------------------------------------------------------ member names (critic W6) */

const doc = Buffer.from('<Document>x</Document>');

test('member names that climb out, are absolute, use backslashes or drive letters are refused', () => {
  for (const name of [
    '../../../etc/evil.xml',
    'statements/../../evil.xml',
    '..',
    '/abs/path.xml',
    '\\abs.xml',
    'dir\\..\\evil.xml',
    'C:evil.xml',
    'c:/windows/evil.xml',
    './camt.053.xml',
    'a//b.xml',
    'a\u0001.xml',
    'a\u007f.xml',
  ]) {
    const res = checkZipContainer(buildZip([{ name, data: doc }]));
    assert.equal(res.ok, false, JSON.stringify(name));
    assert.match(res.message, /member name/, JSON.stringify(name));
  }
});

test('duplicate member names are refused, also when they differ only in case', () => {
  const twice = buildZip([{ name: '../../../etc/evil.xml', data: doc }, { name: '/abs/path.xml', data: doc }, { name: '../../../etc/evil.xml', data: doc }]);
  assert.equal(checkZipContainer(twice).ok, false, 'critic Z1');
  assert.match(checkZipContainer(buildZip([{ name: 'camt.053_a.xml', data: doc }, { name: 'camt.053_a.xml', data: doc }])).message, /duplicate member name/);
  assert.match(checkZipContainer(buildZip([{ name: 'camt.053_a.xml', data: doc }, { name: 'CAMT.053_A.xml', data: doc }])).message, /duplicate member name/);
});

test('a member name that is not UTF-8 is refused', () => {
  const zip = buildZip([{ name: 'x.xml', data: doc }]);
  const bad = Buffer.from(zip);
  bad[30] = 0xff; // the local name's first byte
  bad[bad.readUInt32LE(bad.length - 22 + 16) + 46] = 0xff; // and the central name's
  assert.match(checkZipContainer(bad).message, /member name/);
});

test('clean relative names pass: flat, in a folder, and a folder entry of size zero', () => {
  const res = checkZipContainer(buildZip([{ name: 'statements/', data: Buffer.alloc(0) }, { name: 'statements/camt.053_CH0000000000000004711_1.xml', data: doc }, { name: 'camt.053 v08.xml', data: doc }]));
  assert.equal(res.ok, true, res.message);
  assert.deepEqual(res.members.map((m) => m.name), ['statements/', 'statements/camt.053_CH0000000000000004711_1.xml', 'camt.053 v08.xml']);
  assert.equal(checkZipContainer(buildZip([{ name: 'statements/', data: doc }])).ok, false, 'a folder entry with data');
});

test('a local header that says encrypted while the central record does not is refused', () => {
  const zip = buildZip(files);
  const mismatch = Buffer.from(zip);
  mismatch.writeUInt16LE(mismatch.readUInt16LE(6) | 0x0001, 6); // member 1, local general-purpose flags
  assert.match(checkZipContainer(mismatch).message, /encrypted/);
  const strong = Buffer.from(zip);
  strong.writeUInt16LE(strong.readUInt16LE(6) | 0x0040, 6); // strong encryption, local only
  assert.match(checkZipContainer(strong).message, /encrypted/);
});
