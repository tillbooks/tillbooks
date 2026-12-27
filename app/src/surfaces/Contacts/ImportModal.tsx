/**
 * ImportModal, C00's CSV import (spec C00 §6, US-C00.5), built as the owner picked it on 25.12.2026: option «Liste
 * daneben» of `docs/planning/artifacts/import-doppelte-options.html` (view `list`, small picks `open: skip`, `more: show`).
 * That page is the specification of this window: its states (no file yet, reading, error in a row, nothing doubtful,
 * doubtful rows, answered, the company creates them anyway, no rights), its words and its order.
 *
 * - A file is dropped or chosen (the shared `FileDrop`); CSV text pasted onto the window is read like a file.
 * - The rows that look like somebody known are asked BEFORE anything is created (`contacts_import_check`, a look that
 *   writes nothing), each with one answer beside the list of what comes in (`ImportReview.tsx`).
 * - The main button sends ONE `contacts_import` with a resolution for every doubtful row (an archived contact is
 *   brought back with `unarchive_contact` first). Then the window closes and the page says what happened in one line.
 *   A refusal keeps the window open and is shown in it.
 *
 * The engine takes ALREADY-PARSED rows and does no file I/O: the OSS core never reads a path and never enriches from a
 * network. So the parsing happens here, in the browser, and what crosses the wire is rows.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useCan, CAP } from '../../lib/capabilities';
import { csvText, downloadCsv } from '../../lib/csv';
import { useT } from '../../i18n';
import { Modal } from '../../components/Modal';
import { CopyButton } from '../../components/CopyButton';
import { FileDrop } from '../../components/FileDrop';
import { IconButton } from '../../components/IconButton';
import { Tooltip } from '../../components/Tooltip';
import { UploadGlyph, WarnTriangleGlyph } from '../../components/icons';
import { VOCABULARY } from '../../components/icons/vocabulary';
import { ErrorBanner } from '../../components/states';
import { AlertGlyph, LockGlyph } from '../../components/states/glyphs';
import { refusalText } from '../../components/states/refusalText';
import { useRevealAfterDelay, useSkeletonHold } from '../../components/states/useSkeletonTiming';
import type { Err } from '../../lib/client';
import { idemKey } from './model';

import { ImportReview, answerOf, asks, fileLine, namedOf, tallyOf, tallyWords, type Answer, type ImportLook } from './ImportReview';

export interface ImportModalProps {
  workspaceId: string;
  onClose: () => void;
  /** Contacts were created or brought back: the list behind the window reads again. */
  onImported: () => void;
  /** One short line for the page (its toast): what the import did, a template saved, a reading stopped. */
  onSay?: (text: string, tone?: 'success' | 'info') => void;
}

/** The template: the columns the import reads, with rows invented from scratch. */
export const TEMPLATE_NAME = 'kontakte_vorlage.csv';
export const TEMPLATE_ROWS: readonly (readonly string[])[] = [
  ['name', 'rolle', 'art', 'email', 'mwst', 'strasse', 'hausnummer', 'plz', 'ort', 'land', 'währung', 'zahlungsfrist', 'sprache'],
  ['Muster AG', 'customer', 'company', 'info@muster.example', 'CHE-999.999.996 MWST', 'Beispielweg', '12', '8999', 'Probedorf', 'CH', 'CHF', '30', 'de-CH'],
  ['Beispiel Handel GmbH', 'vendor', 'company', 'einkauf@beispiel-handel.example', '', 'Musterstrasse', '3', '3999', 'Beispielwil', 'CH', 'CHF', '', 'de-CH'],
  ['Erika Muster', 'customer', 'person', 'erika.muster@post.example', '', 'Probegasse', '7a', '6999', 'Musterau', 'CH', 'CHF', '10', 'de-CH'],
];

/**
 * Parse CSV text into contact rows. The header names the columns, so an export from another package
 * can be read as-is once its headers are mapped. Unknown columns are ignored rather than refused: a
 * real export carries more than TILL stores, and refusing the whole file for one extra column would
 * make the feature unusable on real data. */
export function parseCsv(text: string): Record<string, string>[] {
  return parseCsvLines(text).rows;
}

/**
 * The same parse with, for each row, the line of the file it stands on (the head is line 1). A blank line or a row
 * of empty cells is dropped from the rows but still counts as a line, so «Zeile 5» is the fifth line the person sees.
 */
export function parseCsvLines(text: string): { rows: Record<string, string>[]; lines: number[] } {
  // A file a spreadsheet saved starts with a byte order mark; it is no part of the first column's name.
  const all = text.replace(/^\uFEFF/, '').split(/\r?\n/).map((l, i) => ({ text: l.trim(), line: i + 1 }));
  const filled = all.filter((l) => l.text !== '');
  if (filled.length < 2) return { rows: [], lines: [] };
  const headLine = (filled[0] as { text: string }).text;
  // A Swiss spreadsheet separates with a semicolon, most other exports with a comma: the head line says which.
  const by = splitLine(headLine, ';').length > splitLine(headLine, ',').length ? ';' : ',';
  const headers = splitLine(headLine, by).map((h) => h.trim().toLowerCase());
  const rows: Record<string, string>[] = [];
  const lines: number[] = [];
  for (const { text: line, line: at } of filled.slice(1)) {
    const cells = splitLine(line, by);
    const row: Record<string, string> = {};
    headers.forEach((h, i) => {
      const value = (cells[i] ?? '').trim();
      if (value !== '') row[h] = value;
    });
    if (Object.keys(row).length > 0) {
      rows.push(row);
      lines.push(at);
    }
  }
  return { rows, lines };
}

/** Split one CSV line, honouring double-quoted cells that contain the separator. */
function splitLine(line: string, by: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = !quoted;
      continue;
    }
    if (ch === by && !quoted) {
      cells.push(cell);
      cell = '';
      continue;
    }
    cell += ch;
  }
  cells.push(cell);
  return cells;
}

/** The first non-empty cell among a column's accepted header names (German first, then English). */
function pick(r: Record<string, string>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = r[name];
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

/** A `;`-separated tag cell ("Gastro; Zürich") as the engine's string array. */
function tagList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const tags = value
    .split(';')
    .map((tag) => tag.trim())
    .filter((tag) => tag !== '');
  return tags.length > 0 ? tags : undefined;
}

const WHOLE_DAYS = /^[0-9]+$/;

/**
 * Map the parsed CSV columns onto the engine's row shape (US-C00.10 defect 7): every column the file
 * carries for a `create_contact` field reaches the engine, street, house number and country included.
 * Terms that are not a whole number are sent as typed, so the engine names the row and the field
 * (`invalid_import_row`) instead of the Studio dropping them silently.
 */
export function toContactRows(parsed: Record<string, string>[]): Record<string, unknown>[] {
  return parsed.map((r) => {
    const row: Record<string, unknown> = {
      partyRole: pick(r, 'rolle', 'partyrole') ?? 'customer',
      name: r.name ?? '',
    };
    const kind = pick(r, 'art', 'kind');
    if (kind !== undefined) row.kind = kind;
    const email = pick(r, 'email', 'e-mail');
    if (email !== undefined) row.email = email;
    const vat = pick(r, 'mwst', 'vatnumber');
    if (vat !== undefined) row.vatNumber = vat;
    const address: Record<string, string> = {};
    const street = pick(r, 'strasse', 'street');
    if (street !== undefined) address.street = street;
    const houseNo = pick(r, 'hausnummer', 'nr', 'houseno');
    if (houseNo !== undefined) address.houseNo = houseNo;
    const zip = pick(r, 'plz', 'zip');
    if (zip !== undefined) address.zip = zip;
    const city = pick(r, 'ort', 'city');
    if (city !== undefined) address.city = city;
    const country = pick(r, 'land', 'country');
    if (country !== undefined) address.country = country;
    if (Object.keys(address).length > 0) row.address = address;
    const currency = pick(r, 'währung', 'currency', 'defaultcurrency');
    if (currency !== undefined) row.defaultCurrency = currency.toUpperCase();
    const terms = pick(r, 'zahlungsfrist', 'terms', 'paymenttermsdays');
    if (terms !== undefined) row.paymentTermsDays = WHOLE_DAYS.test(terms) ? Number(terms) : terms;
    const lang = pick(r, 'sprache', 'lang');
    if (lang !== undefined) row.lang = lang;
    const roles = tagList(pick(r, 'rollen', 'roles'));
    if (roles !== undefined) row.roles = roles;
    const segments = tagList(pick(r, 'segmente', 'segments'));
    if (segments !== undefined) row.segments = segments;
    const description = pick(r, 'beschreibung', 'description');
    if (description !== undefined) row.description = description;
    return row;
  });
}

/** A file that was read: its name and what it holds. */
interface ReadFile {
  name: string;
  parsed: Record<string, string>[];
  lines: number[];
}

/** Where the window stands: no file yet, a file being read, a file that could not be taken, a file laid open. */
type Stage = { at: 'empty' } | { at: 'reading'; name: string } | { at: 'refused'; name: string; lines: number[]; error: Err | 'no_rows' } | { at: 'open'; file: ReadFile; look: ImportLook };

const FIELD_WORDS: Record<string, string> = { paymentTermsDays: 'contact.import.refused.terms', defaultCurrency: 'contact.import.refused.currency' };

const Download = VOCABULARY.download.glyph;
const Copy = VOCABULARY.copy.glyph;

export function ImportModal({ workspaceId, onClose, onImported, onSay }: ImportModalProps) {
  const t = useT();
  const client = useClient();
  // `contacts_import` asks for the right to manage master data; the look before it only for the right to read them.
  const mayImport = useCan(CAP.manageMasterData);
  const [stage, setStage] = useState<Stage>({ at: 'empty' });
  const [answers, setAnswers] = useState<ReadonlyMap<number, Answer>>(new Map());
  const [refusal, setRefusal] = useState<Err | null>(null);
  const [sending, setSending] = useState(false);
  // One key for one set of answers on one file: a second press after a lost answer creates nothing twice.
  const sendKey = useRef({ of: '', key: '' });
  // Each reading has a number: an answer for a reading that was stopped or replaced is dropped.
  const reading = useRef(0);
  const revealBusy = useRevealAfterDelay();
  const holdBusy = useSkeletonHold(stage.at === 'reading');

  /** Read a file's text: parse it here, then let the engine look through it without writing. */
  async function read(name: string, text: Promise<string> | string) {
    const mine = ++reading.current;
    setStage({ at: 'reading', name });
    setAnswers(new Map());
    setRefusal(null);
    const { rows: parsed, lines } = parseCsvLines(await text);
    if (mine !== reading.current) return;
    if (parsed.length === 0) {
      setStage({ at: 'refused', name, lines, error: 'no_rows' });
      return;
    }
    const resp = await client.call('contacts_import_check', { workspaceId, rows: toContactRows(parsed) });
    if (mine !== reading.current) return;
    if (isErr(resp.body)) {
      setStage({ at: 'refused', name, lines, error: resp.body });
      return;
    }
    const seen = resp.body as unknown as ImportLook;
    setStage({ at: 'open', file: { name, parsed, lines }, look: { usual: seen.usual === 'import' ? 'import' : 'review', known: Array.isArray(seen.known) ? seen.known : [] } });
  }

  const otherFile = () => {
    reading.current++;
    setStage({ at: 'empty' });
    setAnswers(new Map());
    setRefusal(null);
  };

  // CSV text pasted onto the window is read like a file. A paste into a field (the filter of a column) stays the field's.
  const readRef = useRef(read);
  readRef.current = read;
  const pastedName = t('contact.import.pasted');
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      const file = event.clipboardData?.files?.[0];
      const text = event.clipboardData?.getData('text') ?? '';
      if (file !== undefined) void readRef.current(file.name, file.text());
      else if (text.trim() !== '') void readRef.current(pastedName, text);
      else return;
      event.preventDefault();
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [pastedName]);

  const open = stage.at === 'open' ? stage : null;
  const rows = open === null ? [] : toContactRows(open.file.parsed);
  const lineOf = (row: number): number => open?.file.lines[row] ?? fileLine(row);
  const tally = open === null ? null : tallyOf(rows.length, open.look, answers);

  async function run(file: ReadFile, seen: ImportLook, said: ReadonlyMap<number, Answer>) {
    setSending(true);
    setRefusal(null);
    const asked = asks(seen);
    let restored = 0;
    for (const known of seen.known) {
      if (!asked || said.get(known.row) !== 'restore') continue;
      // The contact the card names, never another one behind it.
      const archived = namedOf(known).contact;
      if (archived === undefined || !archived.archived) continue;
      const back = await client.call('unarchive_contact', { workspaceId, contactId: archived.contactId });
      if (isErr(back.body)) {
        setSending(false);
        if (restored > 0) onImported();
        setRefusal(back.body);
        return;
      }
      restored++;
    }
    // Every doubtful row is named: what the person said, else the company's usual. Nothing is left to a guess.
    const resolutions = seen.known.map((known) => ({ row: known.row, action: answerOf(asked ? said.get(known.row) : undefined, seen.usual) }));
    const of = JSON.stringify([rows, resolutions]);
    if (sendKey.current.of !== of) sendKey.current = { of, key: idemKey('import') };
    const resp = await client.call('contacts_import', {
      workspaceId,
      rows,
      ...(resolutions.length > 0 ? { resolutions } : {}),
      idempotencyKey: sendKey.current.key,
    });
    setSending(false);
    if (isErr(resp.body)) {
      // The key is kept only for an answer that never came. A refusal the engine gave is remembered under its key, so
      // the next press asks afresh: what was refused may have been cured meanwhile.
      if (resp.body.error !== 'transport_error') sendKey.current = { of: '', key: '' };
      if (restored > 0) onImported();
      setRefusal(resp.body);
      return;
    }
    // What the engine did, not what the window expected: a contact that became known in between is counted as left out.
    const created = (resp.body as unknown as { created?: number }).created ?? 0;
    const left = file.parsed.length - created - restored;
    onImported();
    onSay?.(
      [
        t('contact.import.done.created', { n: String(created) }),
        ...(restored > 0 ? [t('contact.import.done.restored', { n: String(restored) })] : []),
        ...(left > 0 ? [t('contact.import.done.left', { n: String(left) })] : []),
      ].join(', '),
    );
    onClose();
  }

  /** The refusal of a file in words: the row and the field the engine names, in the file's own line numbers. */
  const lineAt = (error: Err, lines: number[]): string | null => (typeof error.row === 'number' ? String(lines[error.row] ?? fileLine(error.row)) : null);
  const refusedText = (error: Err | 'no_rows', lines: number[]): string => {
    if (error === 'no_rows') return t('contact.import.refused.noRows');
    const at = lineAt(error, lines);
    const key = typeof error.field === 'string' ? FIELD_WORDS[error.field] : undefined;
    if (error.error === 'invalid_import_row' && at !== null && key !== undefined) return t(key, { row: at, value: String(error.value ?? '') });
    if (error.error === 'invalid_import_format' && at !== null) return t('contact.import.refused.row', { row: at });
    return refusalText(t, error);
  };
  /** The same for the agent, to copy: the file, the engine's code, the line and the field. */
  const refusedCode = (name: string, error: Err | 'no_rows', lines: number[]): string =>
    error === 'no_rows' ? `${name}: no rows` : [`${name}:`, error.error, ...(lineAt(error, lines) !== null ? [lineAt(error, lines)] : []), ...(typeof error.field === 'string' ? [error.field] : [])].join(' ');

  let footer: ReactNode;
  if (open !== null && tally !== null) {
    const n = tally.make + tally.back;
    const label = t(tally.back > 0 ? 'contact.import.take' : 'contact.import.create', { n: String(n) });
    const words = tallyWords(t, tally);
    const held = !mayImport ? t('contact.import.noRight') : n === 0 ? t('contact.import.nothing') : null;
    footer = (
      <>
        <span className="ct-imp-sum">
          {words !== '' && <span>{words}</span>}
          {tally.open > 0 && (
            <span className="ct-imp-warn">
              <WarnTriangleGlyph size={14} />
              {t('contact.import.openLeft', { n: String(tally.open) })}
            </span>
          )}
        </span>
        <Tooltip content={held ?? ''} suppressed={held === null}>
          <button
            type="button"
            className={held === null ? 'btn ct-imp-main' : 'btn ct-imp-main ct-imp-main--held'}
            aria-disabled={held !== null ? true : undefined}
            disabled={sending}
            onClick={() => {
              if (held === null) void run(open.file, open.look, answers);
            }}
          >
            {!mayImport && <LockGlyph size={16} />}
            {label}
          </button>
        </Tooltip>
      </>
    );
  } else if (stage.at === 'reading') {
    footer = (
      <button
        type="button"
        className="btn btn--secondary"
        onClick={() => {
          otherFile();
          onSay?.(t('contact.import.cancelled'), 'info');
        }}
      >
        {t('contact.cancel')}
      </button>
    );
  }

  const fileName = stage.at === 'empty' ? '' : stage.at === 'open' ? stage.file.name : stage.name;
  const headActions = (
    <>
      <span className="ct-imp-name">{fileName}</span>
      {open !== null && <IconButton icon="import" glyph={UploadGlyph} name={t('contact.import.otherFile')} context={t('contact.action.importContext')} small placement="bottom" onClick={otherFile} />}
    </>
  );

  let body: ReactNode;
  if (stage.at === 'reading' || (holdBusy && stage.at !== 'empty')) {
    const name = stage.at === 'reading' ? stage.name : fileName;
    body = (
      <div className="ct-imp-busy" ref={revealBusy} data-pending="" role="status" aria-busy="true">
        <span className="ct-imp-reading">
          <Refresh size={14} />
          {t('contact.import.reading', { name })}
        </span>
        <div className="ct-imp-sk" aria-hidden="true">
          {SKELETON_ROWS.map((name) => (
            <div key={name}>
              {[30, name, 60, 70, 55].map((width, i) => (
                <span key={i} style={{ width: `${width}%` }} />
              ))}
            </div>
          ))}
        </div>
      </div>
    );
  } else if (stage.at === 'empty') {
    body = (
      <FileDrop
        className="ct-imp-drop"
        accept=".csv,text/csv,text/plain"
        prompt={t('contact.import.drop')}
        glyphInButton
        onFiles={(files) => {
          const [file] = files;
          if (file !== undefined) void read(file.name, file.text());
        }}
        beside={
          <button
            type="button"
            className="btn btn--secondary"
            onClick={() => {
              downloadCsv(TEMPLATE_NAME, csvText(TEMPLATE_ROWS));
              onSay?.(t('contact.import.templateSaved', { name: TEMPLATE_NAME }));
            }}
          >
            <Download size={16} />
            {t('contact.import.template')}
          </button>
        }
      />
    );
  } else if (stage.at === 'refused') {
    const { name, error, lines } = stage;
    body = (
      <div className="ct-imp-refused" role="alert">
        <div className="ct-imp-refused-text">
          <AlertGlyph size={16} />
          <span>{refusedText(error, lines)}</span>
        </div>
        <div className="ct-imp-acts">
          <button type="button" className="btn btn--secondary" onClick={otherFile}>
            <UploadGlyph size={16} />
            {t('contact.import.otherFile')}
          </button>
          <CopyButton value={refusedCode(name, error, lines)} idleText={t('contact.import.copyMessage')} label={t('contact.import.copyMessage')} className="btn btn--secondary ct-imp-copy" trailing={<Copy size={16} />} />
        </div>
      </div>
    );
  } else {
    body = (
      <>
        {refusal !== null && (
          <div className="ct-imp-refusal">
            <ErrorBanner error={refusal} />
          </div>
        )}
        <ImportReview rows={rows} look={stage.look} lineOf={lineOf} answers={answers} onAnswer={setAnswers} locked={!mayImport} />
      </>
    );
  }

  return (
    <Modal open onClose={onClose} scrimCloses={false} escapeCloses={answers.size === 0} title={t('contact.import.title')} closeLabel={t('contact.close')} headActions={headActions} footer={footer}>
      <div className={open !== null && open.look.known.length > 0 ? 'ct-imp-win ct-imp-win--wide' : 'ct-imp-win'}>{body}</div>
    </Modal>
  );
}

const Refresh = VOCABULARY.refresh.glyph;

/** The shape of the list a file becomes, while it is read: eight rows, the name a little shorter on each (the picked page's skeleton). */
const SKELETON_ROWS = [90, 85, 80, 75, 70, 65, 60, 55];
