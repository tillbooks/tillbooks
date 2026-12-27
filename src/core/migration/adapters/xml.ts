/**
 * The AbaConnect XML reader (G18 US-G18.5), repaired for D286 point 4 (17.12.2026, rows `his-collective`, `rd-xml`).
 *
 * It reads the AbaConnect interchange envelope (Abacus / AbaNinja lineage), whose published shape is
 * `AbaConnectContainer > TaskCount, Task+ > Parameter, Transaction > <RecordElement mode='SAVE'> ...`. A FIBU
 * booking (`Entry`) nests a `CollectiveInformation` and one or more `SingleInformation` blocks (a collective entry,
 * Sammelbuchung, carries N positions); every sub-area carries its own `mode` attribute too.
 *
 * WHY A SMALL TREE READER AND NOT THE REGEX OF camt. The first version mirrored A20's camt technique (first or all
 * bodies of a tag by regex) and that technique cannot see nesting: a collective entry parsed to one EMPTY row, only
 * the first `Task` was read, CDATA and character references stayed raw, a self-closing element swallowed the next
 * fields, a repeated field kept its last value, the declared encoding was ignored and a record marked for deletion
 * came through as data. So this file holds a minimal element-tree reader of its own: elements, attributes, text,
 * CDATA, comments and processing instructions, nothing more (no DTD, no external entity, no namespace resolution:
 * prefixes are dropped). Still no dependency, no `node:fs`, no socket, and pure.
 *
 * HOW A RECORD BECOMES ROWS. Each record element under every `Transaction` of every `Task` is one row of dotted
 * column paths (`EntryNumber`, `CollectiveInformation.Account`, `SingleInformation.AmountData.Amount`). When a record
 * repeats one child block (the positions of a collective entry), it fans out to one row per repetition, each
 * carrying the record's other fields, so no position is lost. A repeated leaf keeps every value (`Text`,
 * `Text[2]`). A record whose `mode` reads DELETE (or REMOVE) is never data: it is counted in a warning and left out.
 */

import type { ParseResult, ParseFailure } from './parse.js';

interface XmlElement {
  readonly name: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: XmlElement[];
  text: string;
}

/** Decode the five predefined entities and every decimal or hexadecimal character reference. */
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|quot|apos|amp);/g, (whole, ref: string) => {
    if (ref === 'lt') return '<';
    if (ref === 'gt') return '>';
    if (ref === 'quot') return '"';
    if (ref === 'apos') return "'";
    if (ref === 'amp') return '&';
    const code = ref.startsWith('#x') ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** Drop a namespace prefix: `ns:Address` reads as `Address`. */
function localName(name: string): string {
  const i = name.indexOf(':');
  return i < 0 ? name : name.slice(i + 1);
}

/** The name an attribute is kept under: what stands behind its last letter that is not ASCII, from a letter on (`ü:mode` is `mode`). */
function attrName(written: string): string | null {
  let from = written.length;
  while (from > 0 && /[\w.:-]/.test(written[from - 1]!)) from -= 1;
  const first = written.slice(from).search(/[A-Za-z_]/);
  return first === -1 ? null : localName(written.slice(from + first));
}

function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(/(?<=\s)([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const name = attrName(m[1]!);
    if (name !== null) out[name] = decodeEntities(m[2] ?? m[3] ?? '');
  }
  return out;
}

/**
 * So many signs the names of a field and of every block around it may have together, one more for each. Our longest field of
 * the format needs a tenth of it. One bound for two things: a field is kept under that path, so each path is written once per
 * field and never long, and nothing nests deeper than the readers below can follow by calling themselves
 * (docs/planning/security-abacus-reader-design.md).
 */
const PATH_MAX = 500;

/** So many copied fields any file may have, however short it is. */
const COPIES_MIN = 1_000_000;

/** A minimal, non-validating element tree. Returns null when the markup does not close, `too_long` past `PATH_MAX`. */
function parseTree(xml: string): XmlElement | null | 'too_long' {
  const root: XmlElement = { name: '#root', attrs: {}, children: [], text: '' };
  const stack: XmlElement[] = [root];
  let pathLength = 0;
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    const top = stack[stack.length - 1] as XmlElement;
    if (lt < 0) {
      top.text += decodeEntities(xml.slice(i));
      break;
    }
    if (lt > i) top.text += decodeEntities(xml.slice(i, lt));
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      if (end < 0) return null;
      i = end + 3;
    } else if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) return null;
      top.text += xml.slice(lt + 9, end);
      i = end + 3;
    } else if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      if (end < 0) return null;
      i = end + 2;
    } else if (xml.startsWith('<!', lt)) {
      // A DOCTYPE or other declaration: skipped, never expanded.
      const end = xml.indexOf('>', lt + 2);
      if (end < 0) return null;
      i = end + 1;
    } else if (xml.startsWith('</', lt)) {
      const end = xml.indexOf('>', lt + 2);
      if (end < 0) return null;
      const name = localName(xml.slice(lt + 2, end).trim());
      if (stack.length < 2 || top.name !== name) return null;
      stack.pop();
      pathLength -= name.length + 1;
      i = end + 1;
    } else {
      const m = /^<([A-Za-z_][\w.:-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/.exec(xml.slice(lt));
      if (m === null) return null;
      const el: XmlElement = { name: localName(m[1] as string), attrs: parseAttrs(m[2] ?? ''), children: [], text: '' };
      top.children.push(el);
      if (pathLength + el.name.length + 1 > PATH_MAX) return 'too_long';
      if (m[3] !== '/') {
        stack.push(el);
        pathLength += el.name.length + 1;
      }
      i = lt + m[0].length;
    }
  }
  return stack.length === 1 ? root : null;
}

function childrenNamed(el: XmlElement, name: string): XmlElement[] {
  return el.children.filter((c) => c.name.toLowerCase() === name.toLowerCase());
}

const DELETE_MODES = new Set(['delete', 'remove']);

function isDeleteRecord(el: XmlElement): boolean {
  const mode = Object.entries(el.attrs).find(([k]) => k.toLowerCase() === 'mode')?.[1];
  return mode !== undefined && DELETE_MODES.has(mode.trim().toLowerCase());
}

/** True when a block anywhere below `el` (not `el` itself) is marked for deletion. */
function holdsDeletedBlock(el: XmlElement): boolean {
  return el.children.some((c) => c.children.length > 0 && (isDeleteRecord(c) || holdsDeletedBlock(c)));
}

/** One row being filled, and how often each key was given: the second `Text` is `Text[2]`. */
interface Filling {
  row: Record<string, string>;
  given: Map<string, number>;
}

function put(to: Filling, key: string, value: string): void {
  const n = (to.given.get(key) ?? (key in {} ? 1 : 0)) + 1; // a leaf called like a member of every object has its place taken
  to.given.set(key, n);
  to.row[n === 1 ? key : `${key}[${n}]`] = value;
}

/** Flatten an element's leaves and non-repeated blocks into dotted paths. */
function flatten(el: XmlElement, prefix: string, to: Filling): void {
  for (const c of el.children) {
    const path = prefix === '' ? c.name : `${prefix}.${c.name}`;
    if (c.children.length === 0) put(to, path, c.text.trim());
    else flatten(c, path, to);
  }
}

/**
 * The rows of one record. A child block the record repeats (the `SingleInformation` positions of a collective entry)
 * fans the record out to one row per repetition; the first repeated block decides, and any other repeated block is
 * flattened with indexed paths. A repeated block marked for deletion is left out like a deleted record. Any OTHER
 * block marked for deletion (a header, a lone position, a block nested in a position) deletes what holds it: the
 * record, or the position it sits in, never imported half (critic r1). `null` means the whole record is left out.
 * Every position carries the record's own fields again: `copies.left` counts those down, and below zero nothing is copied.
 */
function recordRows(record: XmlElement, onDeletedPart: () => void, copies: { left: number }): Record<string, string>[] | null {
  const counts = new Map<string, number>();
  for (const c of record.children) if (c.children.length > 0) counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
  const fanName = [...counts.entries()].find(([, n]) => n > 1)?.[0];
  const base: Filling = { row: {}, given: new Map() };
  for (const c of record.children) {
    if (c.name === fanName) continue;
    if (c.children.length > 0 && (isDeleteRecord(c) || holdsDeletedBlock(c))) return null;
  }
  for (const c of record.children) {
    if (c.name === fanName) continue;
    if (c.children.length === 0) put(base, c.name, c.text.trim());
    else flatten(c, c.name, base);
  }
  if (fanName === undefined) return [base.row];
  const rows: Record<string, string>[] = [];
  const parts = record.children.filter((c) => c.name === fanName);
  copies.left -= parts.length * Object.keys(base.row).length;
  if (copies.left < 0) return [];
  for (const part of parts) {
    if (isDeleteRecord(part) || holdsDeletedBlock(part)) {
      onDeletedPart();
      continue;
    }
    const filled: Filling = { row: { ...base.row }, given: new Map(base.given) };
    flatten(part, part.name, filled);
    rows.push(filled.row);
  }
  return rows;
}

/**
 * The text of the bytes, in the encoding the XML declaration names (UTF-8 when it names none, as the AbaConnect FAQ
 * says). A UTF-16 byte-order mark wins. An encoding this runtime does not know is read as UTF-8 and said so.
 */
function decodeDeclared(bytes: Uint8Array): { text: string; warning?: string } {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(bytes) };
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(bytes) };
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 200)));
  const declared = /^(?:\uFEFF|\u00EF\u00BB\u00BF)?\s*<\?xml[^>]*\bencoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(head)?.[1];
  if (declared === undefined || /^utf-?8$/i.test(declared)) return { text: new TextDecoder('utf-8').decode(bytes) };
  try {
    return { text: new TextDecoder(declared.toLowerCase()).decode(bytes) };
  } catch {
    return { text: new TextDecoder('utf-8').decode(bytes), warning: `abaconnect: encoding ${declared} is not known, read as UTF-8` };
  }
}

/**
 * Parse an AbaConnect XML envelope into rows: every record of every `Transaction` of every `Task`, collective entries
 * fanned out per position, deleted records left out. The envelope carries an interface `<Version>` but no generation
 * date, so `asAt` is null (US-G09.1's boundary: never a guess). A non-XML or broken payload is a `ParseFailure`, so
 * the file is reported unparseable alone.
 */
export function parseAbaConnect(bytes: Uint8Array): ParseResult | ParseFailure {
  const decoded = decodeDeclared(bytes);
  const raw = decoded.text.replace(/^\uFEFF/, '');
  if (!/<(?:[A-Za-z][\w.-]*:)?AbaConnectContainer[\s>]/i.test(raw)) {
    return { ok: false, reason: 'not_abaconnect' };
  }
  const tree = parseTree(raw);
  if (tree === 'too_long') return { ok: false, reason: 'field_path_too_long' };
  const container = tree === null ? undefined : childrenNamed(tree, 'AbaConnectContainer')[0];
  if (container === undefined) return { ok: false, reason: 'malformed_xml' };
  const warnings: string[] = decoded.warning !== undefined ? [decoded.warning] : [];
  const tasks = childrenNamed(container, 'Task');
  const transactions = tasks.flatMap((t) => childrenNamed(t, 'Transaction'));
  if (transactions.length === 0) {
    // A container with no Transaction is a valid but empty export: zero rows, headers unknown.
    return { headers: [], rows: [], warnings: [...warnings, 'abaconnect: no Transaction block'], asAt: null };
  }
  const countText = childrenNamed(container, 'TaskCount')[0]?.text.trim();
  const declaredCount = countText === undefined || countText === '' ? NaN : Number(countText);
  if (Number.isInteger(declaredCount) && declaredCount !== tasks.length) {
    warnings.push(`abaconnect: TaskCount says ${declaredCount}, the file holds ${tasks.length}`);
  }
  const headers: string[] = [];
  const seen = new Set<string>();
  const rows: Record<string, string>[] = [];
  let deleted = 0;
  let deletedParts = 0;
  let emptyRecords = 0;
  // The fields a file's positions repeat are fewer than the signs it is written in, by far. A file made otherwise
  // (thousands of fields times thousands of positions) would fill the memory, so it is refused.
  const copies = { left: COPIES_MIN + raw.length };
  for (const transaction of transactions) {
    for (const record of transaction.children) {
      if (isDeleteRecord(record)) {
        deleted += 1;
        continue;
      }
      const recRows = recordRows(record, () => {
        deletedParts += 1;
      }, copies);
      if (copies.left < 0) return { ok: false, reason: 'too_many_repeated_fields' };
      if (recRows === null) {
        deleted += 1;
        continue;
      }
      for (const row of recRows) {
        if (Object.values(row).every((v) => v === '')) {
          emptyRecords += 1;
          continue;
        }
        for (const col of Object.keys(row)) {
          if (!seen.has(col)) {
            seen.add(col);
            headers.push(col);
          }
        }
        rows.push(row);
      }
    }
  }
  if (tasks.length > 1) warnings.push(`abaconnect: ${tasks.length} tasks read`);
  if (deleted > 0) warnings.push(`abaconnect: ${deleted} record(s) marked for deletion left out`);
  if (deletedParts > 0) warnings.push(`abaconnect: ${deletedParts} position(s) marked for deletion left out`);
  if (emptyRecords > 0) warnings.push(`abaconnect: ${emptyRecords} record(s) without any value left out`);
  return { headers, rows, warnings, asAt: null };
}
