/**
 * US-A11.10, the logo: read a PNG or a JPEG into what a PDF draws. Pure, and never a throw: a file that cannot be drawn
 * answers why, and the paper goes out without it. A JPEG is taken as it is; a PNG is decoded into 8 bit colour and a mask.
 */
import { deflateSync, inflateSync } from 'node:zlib';

export type ImageProblem = 'not_png_or_jpeg' | 'variant_not_supported' | 'too_large' | 'damaged' | 'file_missing';

export interface DrawnImage {
  width: number;
  height: number;
  colorSpace: 'DeviceGray' | 'DeviceRGB' | 'DeviceCMYK';
  filter: 'FlateDecode' | 'DCTDecode';
  data: Buffer;
  /** A CMYK JPEG written by Adobe holds its values inverted. */
  inverted: boolean;
  /** One byte of opacity per point, deflated; null when every point is opaque. */
  mask: Buffer | null;
}

/** A PNG is unpacked in memory: 4 million points are 60 mm at 850 dpi. */
const MAX_POINTS = 4_000_000;
/** A picture this much longer than wide, or wider than long, would be drawn as a line of no width. */
const MAX_RATIO = 1000;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const END_OF_JPEG = Buffer.from([0xff, 0xd9]);
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DEPTHS: Readonly<Record<number, readonly number[]>> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };

export function readImage(bytes: Buffer): DrawnImage | { problem: ImageProblem } {
  try {
    const png = bytes.subarray(0, 8).equals(PNG);
    if (!png && !(bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) return { problem: 'not_png_or_jpeg' };
    const image = png ? readPng(bytes) : readJpeg(bytes);
    if (!('problem' in image) && Math.max(image.width / image.height, image.height / image.width) > MAX_RATIO) return { problem: 'variant_not_supported' };
    return image;
  } catch {
    return { problem: 'damaged' };
  }
}

function readJpeg(b: Buffer): DrawnImage | { problem: ImageProblem } {
  let at = 2;
  let adobe = false;
  let frame: Pick<DrawnImage, 'width' | 'height' | 'colorSpace'> | null = null;
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) return { problem: 'damaged' };
    const marker = b[at + 1]!;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
      continue;
    }
    const length = b.readUInt16BE(at + 2);
    const end = at + 2 + length;
    if (length < 2 || end > b.length || marker === 0xd9) return { problem: 'damaged' };
    if (marker === 0xee && length >= 14 && b.toString('latin1', at + 4, at + 9) === 'Adobe') adobe = true;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const colorSpace = ({ 1: 'DeviceGray', 3: 'DeviceRGB', 4: 'DeviceCMYK' } as const)[b[at + 9]!];
      // Baseline, extended and progressive in 8 bit are what a PDF's DCTDecode reads.
      if (marker > 0xc2 || b[at + 4] !== 8 || colorSpace === undefined) return { problem: 'variant_not_supported' };
      frame = { height: b.readUInt16BE(at + 5), width: b.readUInt16BE(at + 7), colorSpace };
    }
    if (marker === 0xda) {
      // A file cut off in its scan has no end marker: it would print only its upper part.
      if (frame === null || frame.width === 0 || frame.height === 0 || b.indexOf(END_OF_JPEG, end) < 0) return { problem: 'damaged' };
      return { ...frame, filter: 'DCTDecode', data: b, inverted: adobe && frame.colorSpace === 'DeviceCMYK', mask: null };
    }
    at = end;
  }
  return { problem: 'damaged' };
}

function readPng(b: Buffer): DrawnImage | { problem: ImageProblem } {
  if (b.length < 33 || b.toString('latin1', 12, 16) !== 'IHDR') return { problem: 'damaged' };
  const width = b.readUInt32BE(16);
  const height = b.readUInt32BE(20);
  const depth = b[24]!;
  const type = b[25]!;
  if (width === 0 || height === 0) return { problem: 'damaged' };
  if (width * height > MAX_POINTS) return { problem: 'too_large' };
  if (DEPTHS[type]?.includes(depth) !== true || b[28] !== 0) return { problem: 'variant_not_supported' };

  let palette: Buffer | null = null;
  let clear: Buffer | null = null;
  const parts: Buffer[] = [];
  for (let at = 33; at + 12 <= b.length; ) {
    const length = b.readUInt32BE(at);
    const name = b.toString('latin1', at + 4, at + 8);
    if (at + 12 + length > b.length) return { problem: 'damaged' };
    const body = b.subarray(at + 8, at + 8 + length);
    if (name === 'PLTE') palette = body;
    else if (name === 'tRNS') clear = body;
    else if (name === 'IDAT') parts.push(body);
    else if (name === 'IEND') break;
    at += 12 + length;
  }
  if (type === 3 && palette === null) return { problem: 'damaged' };

  const channels = CHANNELS[type]!;
  const rowBytes = Math.ceil((width * channels * depth) / 8);
  const size = (rowBytes + 1) * height;
  const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: size });
  if (raw.length !== size) return { problem: 'damaged' };
  unfilter(raw, rowBytes, height, Math.max(1, (channels * depth) / 8));

  const gray = type === 0 || type === 4;
  const color = Buffer.alloc(width * height * (gray ? 1 : 3));
  const mask = Buffer.alloc(width * height, 255);
  const top = 2 ** depth - 1;
  // The one colour a file without an opacity channel names as see-through.
  const key = clear !== null && type !== 3 && clear.length >= channels * 2 ? Array.from({ length: channels }, (_, i) => clear.readUInt16BE(i * 2)) : null;
  const sample = (row: number, i: number): number => {
    if (depth === 8) return raw[row + i]!;
    if (depth === 16) return raw.readUInt16BE(row + i * 2);
    return (raw[row + ((i * depth) >> 3)]! >> (8 - depth - ((i * depth) & 7))) & top;
  };
  const to8 = (v: number): number => (depth === 8 ? v : Math.round((v * 255) / top));
  for (let y = 0; y < height; y += 1) {
    const row = y * (rowBytes + 1) + 1;
    for (let x = 0; x < width; x += 1) {
      const p = y * width + x;
      const v = (c: number): number => sample(row, x * channels + c);
      if (type === 3) {
        const at = v(0) * 3;
        if (at + 3 > palette!.length) return { problem: 'damaged' };
        palette!.copy(color, p * 3, at, at + 3);
        mask[p] = clear?.[at / 3] ?? 255;
      } else {
        const colors = gray ? 1 : 3;
        for (let c = 0; c < colors; c += 1) color[p * colors + c] = to8(v(c));
        if (channels > colors) mask[p] = to8(v(colors));
        else if (key !== null && key.every((k, c) => v(c) === k)) mask[p] = 0;
      }
    }
  }
  return {
    width,
    height,
    colorSpace: gray ? 'DeviceGray' : 'DeviceRGB',
    filter: 'FlateDecode',
    data: deflateSync(color),
    inverted: false,
    mask: mask.every((a) => a === 255) ? null : deflateSync(mask),
  };
}

/** Undo the five row filters in place (PNG 3rd edition, 9.2). `step` is the bytes of one point, at least one. */
function unfilter(raw: Buffer, rowBytes: number, height: number, step: number): void {
  for (let y = 0; y < height; y += 1) {
    const row = y * (rowBytes + 1) + 1;
    const kind = raw[row - 1]!;
    if (kind > 4) throw new Error('unknown filter');
    for (let i = 0; i < rowBytes; i += 1) {
      const a = i >= step ? raw[row + i - step]! : 0;
      const up = y > 0 ? raw[row + i - rowBytes - 1]! : 0;
      const c = i >= step && y > 0 ? raw[row + i - rowBytes - 1 - step]! : 0;
      raw[row + i] = raw[row + i]! + [0, a, up, (a + up) >> 1, paeth(a, up, c)][kind]!;
    }
  }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
