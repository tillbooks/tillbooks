/**
 * What a valuation run says about the write-downs in it (J06 §11): those a person should look at again. Quiet lines beside the figure, never a block. Renders nothing when there is nothing to say.
 */
import { useI18n, formatMoney, formatDate } from '../i18n';

interface Note {
  kind: 'review' | 'goods_elsewhere' | 'not_reached' | 'binds' | 'later' | 'replaced';
  item: string;
  /** The place or lot the statement is about, empty for the whole item. */
  scope: string;
  value: number;
  since: string;
  /** Units there now, and the most the statement covered. */
  left: number;
  covered: number;
}
type Row = Record<string, unknown>;

const rows = (v: unknown): Row[] => (Array.isArray(v) ? v.filter((r): r is Row => r !== null && typeof r === 'object') : []);
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
const note = (kind: Note['kind'], r: Row): Note => ({
  kind,
  item: String(r.itemName ?? r.itemId ?? ''),
  scope: [r.lotNumber, r.locationName].filter((x) => typeof x === 'string').join(', '),
  value: num(r.unitValueRappen),
  // To look at again: the day the value is of, also when it was only confirmed since.
  since: String((kind === 'review' ? r.valueFrom : undefined) ?? r.since ?? ''),
  left: num(r.leftQty),
  covered: num(r.coveredQty),
});

/** Read from the answer of `inventory_valuation_create`, `_get` or `_post`. */
export function writeDownNotes(body: unknown): Note[] {
  const b = (body ?? {}) as { writeDownHints?: unknown };
  return rows(b.writeDownHints).flatMap((r) => (r.kind === 'review' || r.kind === 'goods_elsewhere' ? [note(r.kind, r)] : []));
}

/**
 * What a value just recorded for the whole item means beside the others (`inventory_writedown_set`): the places and lots
 * it does not reach or now holds lower, a statement for more units it replaced, and one that counts from a later day.
 */
export function recordedNotes(body: unknown): Note[] {
  const b = (body ?? {}) as { writeDown?: Row; replaced?: Row | null; notReached?: unknown; nowBinds?: unknown; laterStatements?: unknown };
  const replaced = b.replaced ?? null;
  const fewer = replaced !== null && typeof b.writeDown?.qty === 'number' && (replaced.qty === null || num(replaced.qty) > b.writeDown.qty);
  return [
    ...rows(b.notReached).map((r) => note('not_reached', r)),
    ...rows(b.nowBinds).map((r) => note('binds', r)),
    ...(fewer ? [note('replaced', replaced)] : []),
    ...rows(b.laterStatements).map((r) => note('later', r)),
  ];
}

export function WriteDownNotes({ notes }: { notes: readonly Note[] }) {
  const { t } = useI18n();
  if (notes.length === 0) return null;
  return (
    <ul aria-label={t('invValuation.notes.label')} data-testid="write-down-notes">
      {notes.map((n, i) => (
        <li key={i}>{t(`invValuation.notes.${n.kind}`, { item: n.item, scope: n.scope === '' ? t('invValuation.notes.whole') : n.scope, value: formatMoney(n.value, 'CHF'), date: formatDate(n.since), left: String(n.left), covered: String(n.covered) })}</li>
      ))}
    </ul>
  );
}
