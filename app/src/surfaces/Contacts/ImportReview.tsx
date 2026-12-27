/**
 * What the contact import shows of a file that was read, the owner's pick of 25.12.2026 «Liste daneben» as drawn on
 * `docs/planning/artifacts/import-doppelte-options.html` (view `list`): on the left one card per row that looks like
 * somebody known, with the contact it looks like and one answer as an icon (its words on hover); on the right the file,
 * with what happens to every row. An answered card folds to a line. Nothing is written here: the answers go out with the
 * one `contacts_import` call (`ImportModal.tsx`).
 *
 * His two small picks: a row nobody answered is not created and the foot says so (`open: skip`), and where the file knows
 * more than TILL only the difference is shown (`more: show`), nothing is taken over. Under the company's
 * `contacts.import_duplicate = import` nothing is asked: the table alone, and the row says whom it resembles.
 */
import { useState } from 'react';

import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { useHeaderFilter, type HeaderColumn } from '../../components/HeaderFilter';
import { IconButton } from '../../components/IconButton';
import { Tooltip } from '../../components/Tooltip';
import { ChevronDownGlyph, ChevronRightGlyph, WarnTriangleGlyph } from '../../components/icons';
import { VOCABULARY } from '../../components/icons/vocabulary';
import { formatDate } from '../../lib/format';
import { PHONE, useMedia } from '../../lib/useMedia';
import { useT } from '../../i18n';

export type Answer = 'import' | 'skip' | 'restore';
type Signal = 'email' | 'uid' | 'name_zip';

export interface ImportCandidate {
  contactId: string;
  name: string;
  archived: boolean;
  why: Signal[];
  differs: { field: string; file: string; known: string | null }[];
  email?: string | null;
  zip?: string | null;
  city?: string | null;
  vatNumber?: string | null;
  partyRole?: string | null;
  lastInvoiceDate?: string | null;
}

export interface ImportLook {
  usual: 'import' | 'review';
  known: {
    row: number;
    candidates: ImportCandidate[];
    sameAsRows: { row: number; why: Signal[] }[];
  }[];
}

/** What `contacts_import` is told about a doubtful row: the answer, else the company's usual. Bringing back is a skip. */
export function answerOf(answer: Answer | undefined, usual: ImportLook['usual']): 'import' | 'skip' {
  if (answer === undefined) return usual === 'import' ? 'import' : 'skip';
  return answer === 'import' ? 'import' : 'skip';
}

/** A file's line where the text has no gaps: the head is line 1, the first row line 2. */
export const fileLine = (row: number): number => row + 2;

/** Does the window ask at all? Not without a doubtful row, and not where the company creates them anyway. */
export const asks = (look: ImportLook): boolean => look.known.length > 0 && look.usual !== 'import';

/** What the answers so far lead to: the counts the foot and the main button say. */
export interface Tally {
  /** Rows created: the new ones and every doubtful one answered «trotzdem anlegen». */
  make: number;
  /** Archived contacts brought back. */
  back: number;
  /** Rows answered «nicht anlegen». */
  skip: number;
  /** Doubtful rows without an answer. */
  open: number;
}

export function tallyOf(rows: number, look: ImportLook, answers: ReadonlyMap<number, Answer>): Tally {
  if (!asks(look)) return { make: rows, back: 0, skip: 0, open: 0 };
  const said = look.known.map((k) => answers.get(k.row));
  const count = (answer: Answer | undefined) => said.filter((s) => s === answer).length;
  return { make: rows - look.known.length + count('import'), back: count('restore'), skip: count('skip'), open: count(undefined) };
}

/** How sure a sign is: the company number, then the e-mail, then name and postcode. */
const STRENGTH: readonly Signal[] = ['uid', 'email', 'name_zip'];
const rank = (why: readonly Signal[]): number => Math.min(...why.map((signal) => STRENGTH.indexOf(signal)), STRENGTH.length);

/**
 * The ONE contact, or earlier row of the file, a doubtful row is shown with, as the picked page names one: the surest
 * sign first, somebody known before a row of the file. «Zurückholen» brings back exactly this one.
 */
export function namedOf(known: ImportLook['known'][number]): { contact?: ImportCandidate; fileRow?: { row: number; why: Signal[] } } {
  const contact = known.candidates.reduce<ImportCandidate | undefined>((best, c) => (best === undefined || rank(c.why) < rank(best.why) ? c : best), undefined);
  const fileRow = known.sameAsRows.reduce<{ row: number; why: Signal[] } | undefined>((best, s) => (best === undefined || rank(s.why) < rank(best.why) ? s : best), undefined);
  if (contact !== undefined && (fileRow === undefined || rank(contact.why) <= rank(fileRow.why))) return { contact };
  return fileRow === undefined ? {} : { fileRow };
}

type Translate = ReturnType<typeof useT>;

/** The words at the left of the foot, as the picked page builds them: what happens, only once something differs from «all new». */
export function tallyWords(t: Translate, tally: Tally): string {
  return [
    ...(tally.back > 0 ? [t('contact.import.foot.make', { n: String(tally.make) })] : []),
    ...(tally.back > 0 ? [t('contact.import.foot.back', { n: String(tally.back) })] : []),
    ...(tally.skip > 0 ? [t('contact.import.foot.skip', { n: String(tally.skip) })] : []),
  ].join(', ');
}

const place = (zip: string | null | undefined, city: string | null | undefined): string => `${zip ?? ''} ${city ?? ''}`.trim();
const same = (a: string | null | undefined, b: string | null | undefined): boolean => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();

/** One contact or one earlier row of the file a doubtful row looks like. */
interface Like {
  key: string;
  name: string;
  /** Beside the name of an earlier row of the file: «Zeile 3». */
  tail: string;
  why: Signal[];
  email: string;
  place: string;
  uid: string;
  /** The «Stand» line: what TILL holds about the contact, or that it stands in the file too. */
  stand: string;
  archived: boolean;
}

interface Line {
  row: number;
  line: number;
  name: string;
  email: string;
  place: string;
  uid: string;
  /** What happens to the row at the import. */
  then: 'new' | 'open' | Answer | 'similar';
  thenText: string;
}

export interface ImportReviewProps {
  rows: Record<string, unknown>[];
  look: ImportLook;
  /** The line of the file a row stands on. */
  lineOf: (row: number) => number;
  answers: ReadonlyMap<number, Answer>;
  onAnswer: (answers: ReadonlyMap<number, Answer>) => void;
  /** The person may not import: the answers are shown and cannot be given. */
  locked: boolean;
}

/** How many cards and how many rows of the file stand open before «alle zeigen» and «mehr zeigen». */
const CARDS = 12;
const ROWS = 40;

const Undo = VOCABULARY.undo.glyph;
const Edit = VOCABULARY.edit.glyph;
const Sort = VOCABULARY.sort.glyph;

export function ImportReview({ rows, look, lineOf, answers, onAnswer, locked }: ImportReviewProps) {
  const t = useT();
  // One contact laid open, one answered card reopened, as on the picked page.
  const [peek, setPeek] = useState<string | null>(null);
  const [reopened, setReopened] = useState<number | null>(null);
  const [allCards, setAllCards] = useState(false);
  const [limit, setLimit] = useState(ROWS);
  // A phone reads a list row by row: the name and what happens, then the rest on a second line (COMPONENTS.md, block 21).
  const phone = useMedia(PHONE);

  const str = (value: unknown): string => (typeof value === 'string' ? value : '');
  const fileOf = (row: number) => {
    const r = rows[row] ?? {};
    const address = (r.address ?? {}) as { zip?: unknown; city?: unknown };
    return { name: str(r.name), email: str(r.email), place: place(str(address.zip), str(address.city)), uid: str(r.vatNumber) };
  };
  const asked = asks(look);
  const known = new Map(look.known.map((k) => [k.row, k]));
  const why = (signals: Signal[]) => signals.map((signal) => t(`contact.import.why.${signal}`)).join(', ');
  const fileRow = (row: number) => t('contact.import.fileRow', { row: String(lineOf(row)) });

  const standOf = (c: ImportCandidate): string =>
    [
      ...(c.partyRole === 'customer' || c.partyRole === 'vendor' || c.partyRole === 'both' ? [t(`contact.role.${c.partyRole}`)] : []),
      ...(c.archived ? [t('contact.import.archivedWord')] : []),
      ...(typeof c.lastInvoiceDate === 'string' && c.lastInvoiceDate !== '' ? [t('contact.import.lastInvoice', { day: formatDate(c.lastInvoiceDate) })] : []),
    ].join(', ');

  const likeOf = (k: ImportLook['known'][number]): Like | null => {
    const { contact: c, fileRow: earlier } = namedOf(k);
    if (c !== undefined)
      return { key: `${k.row}:${c.contactId}`, name: c.name, tail: '', why: c.why, email: c.email ?? '', place: place(c.zip, c.city), uid: c.vatNumber ?? '', stand: standOf(c), archived: c.archived };
    if (earlier === undefined) return null;
    const other = fileOf(earlier.row);
    return { key: `${k.row}:row${earlier.row}`, name: other.name, tail: fileRow(earlier.row), why: earlier.why, email: other.email, place: other.place, uid: other.uid, stand: t('contact.import.inFile'), archived: false };
  };

  const lines: Line[] = rows.map((_, row) => {
    const file = fileOf(row);
    const k = known.get(row);
    const answer = answers.get(row);
    const then: Line['then'] = k === undefined ? 'new' : !asked ? 'similar' : answer ?? 'open';
    const like = k === undefined ? null : likeOf(k);
    const thenText = then === 'similar' ? t('contact.import.then.similar', { who: like === null ? '' : like.tail !== '' ? like.tail : like.name }) : t(`contact.import.then.${then}`);
    return { row, line: lineOf(row), ...file, then, thenText };
  });

  const headColumns: HeaderColumn<Line>[] = [
    { key: 'line', label: t('contact.import.col.line'), kind: 'number', value: (l) => l.line, align: 'end', filterable: false },
    { key: 'name', label: t('contact.name'), kind: 'text', value: (l) => l.name, filterable: false },
    { key: 'email', label: t('contact.email'), kind: 'text', value: (l) => l.email, filterable: false },
    { key: 'place', label: t('contact.city'), kind: 'text', value: (l) => l.place },
    { key: 'then', label: t('contact.import.col.then'), kind: 'text', value: (l) => l.thenText },
  ];
  // A file is another one each time: its filter and its order start empty and leave nothing behind.
  const head = useHeaderFilter(lines, headColumns, { id: 'contacts.import', remember: false });
  const shown = head.rows.slice(0, limit);

  const marked = reopened ?? (peek === null ? null : Number(peek.split(':')[0]));
  const columns: DataTableColumn<Line>[] = [
    { key: 'line', header: t('contact.import.col.line'), numeric: true, rowHeader: false, render: (l) => <span className="ct-imp-dim">{l.line}</span> },
    { key: 'name', header: t('contact.name'), rowHeader: true, name: true, render: (l) => <span className={l.then === 'skip' ? 'ct-imp-dim' : 'ct-imp-strong'}>{l.name}</span> },
    { key: 'email', header: t('contact.email'), render: (l) => l.email },
    { key: 'place', header: t('contact.city'), render: (l) => <span className="ct-imp-num">{l.place}</span> },
    {
      key: 'then',
      header: t('contact.import.col.then'),
      render: (l) => then(l),
    },
  ];

  const then = (l: Line) =>
    l.then === 'open' ? (
      <span className="ct-imp-warn">
        <WarnTriangleGlyph size={14} />
        {l.thenText}
      </span>
    ) : (
      <span className={l.then === 'skip' ? 'ct-imp-dim' : undefined}>{l.thenText}</span>
    );
  const sorted = head.view.state.sort;
  const sortedBy = sorted === null ? undefined : headColumns.find((c) => c.key === sorted.key);
  const table = phone ? (
    <div className="ct-imp-file ct-imp-file--phone">
      <div className="ct-imp-phone-head">
        <span>{t('contact.import.lines', { n: String(head.rows.length) })}</span>
        <button type="button" className="ct-imp-link" onClick={() => head.view.cycleSort('name')}>
          <Sort size={14} />
          {sorted === null || sortedBy === undefined ? t('contact.import.sort') : t(sorted.dir === 'asc' ? 'contact.import.sortedUp' : 'contact.import.sortedDown', { column: sortedBy.label })}
        </button>
      </div>
      <ul className="ct-imp-phone-rows" aria-label={t('contact.import.fileRows')}>
        {shown.map((l) => (
          <li key={l.row} className={marked === l.row ? 'ct-imp-hit' : undefined}>
            <span className={l.then === 'skip' ? 'ct-imp-dim' : 'ct-imp-strong'}>{l.name}</span>
            {then(l)}
            <span className="ct-imp-phone-more">
              {l.email !== '' && <span>{l.email}</span>}
              {l.place !== '' && <span className="ct-imp-num">{l.place}</span>}
            </span>
          </li>
        ))}
      </ul>
      {head.rows.length > shown.length && (
        <div className="ct-imp-more">
          <button type="button" className="ct-imp-link" onClick={() => setLimit(limit + ROWS)}>
            <ChevronDownGlyph size={14} />
            {t('contact.import.showMore', { shown: String(shown.length), n: String(head.rows.length) })}
          </button>
        </div>
      )}
    </div>
  ) : (
    <div className="ct-imp-file">
      <DataTable
        columns={columns}
        rows={shown}
        rowKey={(l) => String(l.row)}
        headerFilter={head.view}
        tableId="contacts.import"
        caption={t('contact.import.fileRows')}
        signs={false}
        rowClassName={(l) => (marked === l.row ? 'ct-imp-hit' : undefined)}
      />
      {head.rows.length > shown.length && (
        <div className="ct-imp-more">
          <button type="button" className="ct-imp-link" onClick={() => setLimit(limit + ROWS)}>
            <ChevronDownGlyph size={14} />
            {t('contact.import.showMore', { shown: String(shown.length), n: String(head.rows.length) })}
          </button>
        </div>
      )}
    </div>
  );

  if (!asked) return <div className="ct-imp ct-imp--file">{table}</div>;

  const say = (row: number, answer: Answer) => {
    if (locked) return;
    const next = new Map(answers);
    // A second press on the answer in force takes it back.
    if (next.get(row) === answer) next.delete(row);
    else next.set(row, answer);
    setReopened(null);
    setPeek(null);
    onAnswer(next);
  };
  const sayAll = (answer: Answer | null) => {
    const next = new Map(answer === null ? [] : answers);
    if (answer !== null) for (const k of look.known) if (!next.has(k.row)) next.set(k.row, answer);
    setReopened(null);
    setPeek(null);
    onAnswer(next);
  };

  const hits = look.known;
  const open = hits.filter((k) => !answers.has(k.row));
  // More than twelve: the cards down to the twelfth open one, the rest behind «alle zeigen».
  const edge = open[CARDS - 1] ?? open[open.length - 1] ?? hits[CARDS - 1];
  const cards = hits.length > CARDS && !allCards && edge !== undefined ? hits.filter((k) => k.row <= edge.row) : hits;

  const allBar =
    hits.length < 2 || locked ? null : open.length === 0 ? (
      <div className="ct-imp-all">
        <button type="button" className="ct-imp-link" onClick={() => sayAll(null)}>
          <Undo size={14} />
          {t('contact.import.allOpen', { n: String(hits.length) })}
        </button>
      </div>
    ) : (
      <div className="ct-imp-all" role="group" aria-label={t('contact.import.all', { n: String(open.length) })}>
        <span>{t('contact.import.all', { n: String(open.length) })}</span>
        <span className="ct-imp-ics">
          <IconButton icon="reject" name={t('contact.import.allSkip')} context={t('contact.import.all', { n: String(open.length) })} small onClick={() => sayAll('skip')} />
          <IconButton icon="add" name={t('contact.import.allAnyway')} context={t('contact.import.all', { n: String(open.length) })} small onClick={() => sayAll('import')} />
        </span>
      </div>
    );

  return (
    <div className="ct-imp">
      <section className="ct-imp-asks" aria-label={t('contact.import.asks')}>
        {allBar}
        {cards.map((k) => {
          const name = fileOf(k.row).name;
          const answer = answers.get(k.row);
          if (answer !== undefined && reopened !== k.row) {
            const folded = (
              <button
                type="button"
                className="ct-imp-said"
                aria-disabled={locked ? true : undefined}
                onClick={() => {
                  if (!locked) setReopened(k.row);
                }}
              >
                <span className="ct-imp-said-name">{name}</span>
                <b className="ct-imp-said-what">{t(`contact.import.said.${answer}`)}</b>
                {!locked && <Edit size={14} />}
              </button>
            );
            return locked ? <div key={k.row}>{folded}</div> : <Tooltip key={k.row} content={t('contact.import.change')}>{folded}</Tooltip>;
          }
          const file = fileOf(k.row);
          const like = likeOf(k);
          const isOpen = like !== null && peek === like.key;
          const facts: [string, string, string][] = [
            [t('contact.email'), file.email, like?.email ?? ''],
            [t('contact.city'), file.place, like?.place ?? ''],
            [t('contact.import.uid'), file.uid, like?.uid ?? ''],
          ];
          const pressed = (a: Answer) => ({ 'aria-pressed': answer === a, 'aria-disabled': locked ? true : undefined, onClick: () => say(k.row, a) });
          return (
            <div key={k.row} className="ct-imp-card" role="group" aria-label={name}>
              <div className="ct-imp-card-head">
                <b>{name}</b>
                <span className="ct-imp-ics">
                  {like?.archived === true && <IconButton icon="restore" name={t('contact.restore')} context={name} small {...pressed('restore')} />}
                  <IconButton icon="reject" name={t('contact.import.skip')} context={name} small {...pressed('skip')} />
                  <IconButton icon="add" name={t('contact.import.anywayAct')} context={name} small {...pressed('import')} />
                </span>
              </div>
              {like !== null && (
                <div className="ct-imp-like">
                  <span>{t('contact.import.lineWhy', { row: String(lineOf(k.row)), why: why(like.why) })}</span>
                  <button type="button" className="ct-imp-known" aria-expanded={isOpen} onClick={() => setPeek(isOpen ? null : like.key)}>
                    <span>
                      <b>{like.name}</b>
                      {like.tail !== '' && `, ${like.tail}`}
                    </span>
                    {isOpen ? <ChevronDownGlyph size={14} /> : <ChevronRightGlyph size={14} />}
                  </button>
                  {isOpen ? (
                    <dl className="ct-imp-facts">
                      {facts
                        .filter(([, inFile, inTill]) => inFile !== '' || inTill !== '')
                        .map(([label, inFile, inTill]) => (
                          <div key={label}>
                            <dt>{label}</dt>
                            <dd className={same(inFile, inTill) ? undefined : 'ct-imp-differs'}>{inTill !== '' ? inTill : t('contact.import.empty')}</dd>
                          </div>
                        ))}
                      {like.stand !== '' && (
                        <div>
                          <dt>{t('contact.import.stand')}</dt>
                          <dd>{like.stand}</dd>
                        </div>
                      )}
                    </dl>
                  ) : (
                    like.archived && <span>{like.stand}</span>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {cards.length < hits.length && (
          <button type="button" className="ct-imp-link" onClick={() => setAllCards(true)}>
            <ChevronDownGlyph size={14} />
            {t('contact.import.showAll', { shown: String(cards.length), n: String(hits.length) })}
          </button>
        )}
      </section>
      {table}
    </div>
  );
}
