/**
 * Write the sheet's pages as a PDF 1.4: the ops as they are, nothing measured or decided here. Pure and deterministic
 * (no date, no id), so a stored file and a later drawing of the same snapshot are the same bytes.
 *
 * The content streams are not compressed and the base text is WinAnsi, so the words on an invoice can be read out of the
 * file. The embedded face (`./fallbackFont.ts`) is written only into a document that prints a letter Helvetica lacks.
 */
import { renderSwissQrCodePdfOps, SWISS_QR_QUIET_ZONE_MM, PT_PER_MM } from '../swiss-qr-graphic.js';
import type { SwissQrCodeGraphic } from '../swiss-qr-graphic.js';
import { FALLBACK_BOLD, FALLBACK_REGULAR, FALLBACK_UNITS_PER_EM } from './fallbackFont.js';
import type { FallbackFace } from './fallbackFont.js';
import type { DrawnImage } from './image.js';
import { PAGE_HEIGHT } from './model.js';
import type { RuleOp, SheetPage, TextOp, WatermarkOp } from './model.js';
import { fallbackGlyph, MISSING_BOX, WIDTHS_BOLD, WIDTHS_REGULAR, winAnsiByte } from './text.js';

export interface SheetPdfOptions {
  /** The document's title for a reader's window ("Rechnung R-2026-0001"). */
  title: string;
  language: string;
  /** The image of the logo the ops place, or null. */
  logo?: DrawnImage | null;
  /** The symbol the payment part draws, and the payload it holds; null when there is none. */
  graphic: SwissQrCodeGraphic | null;
  payload: string | null;
  /** Written as a PDF comment, for a reader of the file (the machine code of a missing payment part). */
  comment: string | null;
}

const n = (v: number): string => String(Math.round(v * 1000) / 1000);
const Y = (y: number): number => PAGE_HEIGHT - y;
const hex4 = (v: number): string => v.toString(16).toUpperCase().padStart(4, '0');

/** The glyphs of the embedded face a document uses, per weight: glyph number to code point. */
interface Used {
  regular: Map<number, number>;
  bold: Map<number, number>;
}

/** One string as PDF text: a literal in WinAnsi, switching to the embedded face for the letters it lacks. */
function shown(value: string, size: number, bold: boolean, used: Used): string {
  const base = bold ? '/F2' : '/F1';
  const embedded = bold ? '/F4' : '/F3';
  const parts: { face: 'base' | 'embedded'; text: string }[] = [];
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    const byte = winAnsiByte(cp);
    const face = byte !== null ? 'base' : 'embedded';
    let text: string;
    if (byte !== null) {
      text = byte === 0x28 || byte === 0x29 || byte === 0x5c ? `\\${String.fromCharCode(byte)}` : String.fromCharCode(byte);
    } else {
      const drawn = fallbackGlyph(cp, bold) !== null ? cp : MISSING_BOX.codePointAt(0)!;
      const { gid } = fallbackGlyph(drawn, bold)!;
      (bold ? used.bold : used.regular).set(gid, drawn);
      text = hex4(gid);
    }
    const last = parts[parts.length - 1];
    if (last !== undefined && last.face === face) last.text += text;
    else parts.push({ face, text });
  }
  return parts.map((p) => (p.face === 'base' ? `${base} ${n(size)} Tf (${p.text}) Tj` : `${embedded} ${n(size)} Tf <${p.text}> Tj`)).join(' ');
}

const textOp = (t: TextOp, used: Used): string => `BT ${n(t.gray)} g ${n(t.x)} ${n(Y(t.y))} Td ${shown(t.text, t.size, t.bold, used)} ET`;
const ruleOp = (r: RuleOp): string => `${n(r.gray)} G ${n(r.thickness)} w ${n(r.x1)} ${n(Y(r.y1))} m ${n(r.x2)} ${n(Y(r.y2))} l S`;

function watermarkOp(w: WatermarkOp, used: Used): string {
  const a = (w.angle * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const x = w.x - (w.width / 2) * cos;
  const y = Y(w.y) - (w.width / 2) * sin;
  const f = (v: number): string => String(Math.round(v * 1e5) / 1e5);
  return `BT ${n(w.gray)} g ${f(cos)} ${f(sin)} ${f(-sin)} ${f(cos)} ${n(x)} ${n(y)} Tm ${shown(w.text, w.size, true, used)} ET`;
}

function circle(c: { x: number; y: number; r: number; thickness: number }): string {
  const k = c.r * 0.5523;
  const { x, r } = c;
  const y = Y(c.y);
  const p = (a: number, b: number): string => `${n(a)} ${n(b)}`;
  return (
    `0 G ${n(c.thickness)} w ${p(x + r, y)} m ${p(x + r, y + k)} ${p(x + k, y + r)} ${p(x, y + r)} c ${p(x - k, y + r)} ${p(x - r, y + k)} ${p(x - r, y)} c ` +
    `${p(x - r, y - k)} ${p(x - k, y - r)} ${p(x, y - r)} c ${p(x + k, y - r)} ${p(x + r, y - k)} ${p(x + r, y)} c S`
  );
}

function content(page: SheetPage, options: SheetPdfOptions, used: Used): string {
  const out: string[] = [];
  for (const op of page.ops) {
    if (op.op === 'text') out.push(textOp(op, used));
    else if (op.op === 'rule') out.push(ruleOp(op));
    else if (op.op === 'watermark') out.push(watermarkOp(op, used));
    else if (op.op === 'image') out.push(`q ${n(op.width)} 0 0 ${n(op.height)} ${n(op.x)} ${n(Y(op.y + op.height))} cm /Im1 Do Q`);
    else {
      if (op.code.modules !== null) {
        if (options.graphic === null) throw new Error('drawSheetPdf: a payment part with a code needs its symbol');
        const quiet = SWISS_QR_QUIET_ZONE_MM * PT_PER_MM;
        out.push(renderSwissQrCodePdfOps(options.graphic, { xPt: op.code.x - quiet, yPt: Y(op.code.y + op.code.size + quiet) }));
      }
      out.push(...op.rules.map(ruleOp), ...op.circles.map(circle), ...op.texts.map((t) => textOp(t, used)));
    }
  }
  return out.join('\n');
}

const hexText = (t: string): string => `<FEFF${[...Buffer.from(t, 'utf16le').swap16()].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('')}>`;

export function drawSheetPdf(pages: readonly SheetPage[], options: SheetPdfOptions): string {
  const used: Used = { regular: new Map(), bold: new Map() };
  const streams = pages.map((p) => content(p, options, used));

  // Object numbers: 1 catalog, 2 pages, then per page its object and its stream, then the fonts.
  const objects: string[] = [];
  const fontsAt = 3 + pages.length * 2;
  const fonts = ['/F1', '/F2'].map((name, i) => `${name} ${fontsAt + i * 2} 0 R`);
  const fontObjects: string[] = [];
  const base = (name: string, widths: readonly number[], bold: boolean, at: number): void => {
    fontObjects.push(
      `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding /FirstChar 32 /LastChar 255 /Widths [${widths.join(' ')}] /FontDescriptor ${at + 1} 0 R >>`,
      `<< /Type /FontDescriptor /FontName /${name} /Flags 32 /FontBBox [-170 -228 1003 962] /ItalicAngle 0 /Ascent 718 /Descent -207 /CapHeight 718 /StemV ${bold ? 140 : 88} >>`,
    );
  };
  base('Helvetica', WIDTHS_REGULAR, false, fontsAt);
  base('Helvetica-Bold', WIDTHS_BOLD, true, fontsAt + 2);
  const embed = (key: string, face: FallbackFace, glyphs: Map<number, number>, bold: boolean): void => {
    if (glyphs.size === 0) return;
    const at = fontsAt + fontObjects.length;
    fonts.push(`${key} ${at} 0 R`);
    const em = (v: number): number => Math.round((v * 1000) / FALLBACK_UNITS_PER_EM);
    const gids = [...glyphs.keys()].sort((a, b) => a - b);
    const w = gids.map((g) => `${g} [${em(fallbackGlyph(glyphs.get(g)!, bold)!.advance)}]`).join(' ');
    const maps: string[] = [];
    for (let i = 0; i < gids.length; i += 100) {
      const part = gids.slice(i, i + 100);
      maps.push(`${part.length} beginbfchar\n${part.map((g) => `<${hex4(g)}> <${hex4(glyphs.get(g)!)}>`).join('\n')}\nendbfchar`);
    }
    const cmap =
      '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n' +
      `/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${maps.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`;
    const file = Buffer.from(face.deflated, 'base64').toString('latin1');
    fontObjects.push(
      `<< /Type /Font /Subtype /Type0 /BaseFont /${face.name} /Encoding /Identity-H /DescendantFonts [${at + 1} 0 R] /ToUnicode ${at + 4} 0 R >>`,
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${face.name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${at + 2} 0 R /DW 1000 /W [${w}] /CIDToGIDMap /Identity >>`,
      `<< /Type /FontDescriptor /FontName /${face.name} /Flags 4 /FontBBox [${face.bbox.map(em).join(' ')}] /ItalicAngle 0 /Ascent ${em(face.ascent)} /Descent ${em(face.descent)} /CapHeight ${em(face.capHeight)} /StemV ${bold ? 140 : 88} /FontFile2 ${at + 3} 0 R >>`,
      `<< /Length ${file.length} /Length1 ${face.length} /Filter /FlateDecode >>\nstream\n${file}\nendstream`,
      `<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`,
    );
  };
  embed('/F3', FALLBACK_REGULAR, used.regular, false);
  embed('/F4', FALLBACK_BOLD, used.bold, true);

  // The logo after the fonts, its opacity as an image of its own beside it.
  const imageObjects: string[] = [];
  let images = '';
  if (options.logo != null) {
    const { logo } = options;
    const at = fontsAt + fontObjects.length;
    const image = (colorSpace: string, filter: string, extra: string, data: Buffer): string =>
      `<< /Type /XObject /Subtype /Image /Width ${logo.width} /Height ${logo.height} /ColorSpace /${colorSpace} /BitsPerComponent 8 /Filter /${filter}${extra} /Length ${data.length} >>\nstream\n${data.toString('latin1')}\nendstream`;
    images = ` /XObject << /Im1 ${at} 0 R >>`;
    imageObjects.push(image(logo.colorSpace, logo.filter, `${logo.inverted ? ' /Decode [1 0 1 0 1 0 1 0]' : ''}${logo.mask !== null ? ` /SMask ${at + 1} 0 R` : ''}`, logo.data));
    if (logo.mask !== null) imageObjects.push(image('DeviceGray', 'FlateDecode', '', logo.mask));
  }

  objects.push(`<< /Type /Catalog /Pages 2 0 R /Lang (${options.language}) /ViewerPreferences << /DisplayDocTitle true >> >>`);
  objects.push(`<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  pages.forEach((p, i) => {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(p.width)} ${n(p.height)}] /Resources << /Font << ${fonts.join(' ')} >>${images} >> /Contents ${4 + i * 2} 0 R >>`,
      `<< /Length ${streams[i]!.length} >>\nstream\n${streams[i]!}\nendstream`,
    );
  });
  objects.push(...fontObjects, ...imageObjects);
  objects.push(`<< /Title ${hexText(options.title)} >>`);

  let pdf = '%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n';
  // The exact Swiss QR payload as a comment (only its first bytes per character: a comment, not the code), as before.
  if (options.payload !== null) pdf += `%SwissQR:${options.payload.replace(/\r?\n/g, '\\n').replace(/[^\u0000-\u00ff]/g, '?')}\n`;
  if (options.comment !== null) pdf += `%${options.comment.replace(/[^\u0020-\u00ff]/g, '?')}\n`;
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) pdf += `${String(o).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info ${objects.length} 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return pdf;
}
