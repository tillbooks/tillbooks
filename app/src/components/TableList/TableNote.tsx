/**
 * What a list that could not load every row says above its rows, always and whatever is filtered: a sort and a filter only
 * know the rows that are here. Nothing for a complete list, and nothing while the rest is still being read. `UnreadNote`: the
 * custom fields whose values were refused, so that a blank cell is not read as a blank value.
 */
import { useT } from '../../i18n';
import { plainNumber } from '../../lib/plainNumber';
import { IconButton } from '../IconButton';
import { StatusWarnGlyph } from '../icons';
import type { TableLoads } from './loads';

export function TableNote({ loads, rows }: { loads: TableLoads; rows: number }) {
  const t = useT();
  if (loads.complete || loads.reading || loads.asked || (rows === 0 && loads.retry === null)) return null;
  const shown = plainNumber(rows);
  return (
    <p className="data-table-note" role="status">
      <StatusWarnGlyph size={16} />
      <span>{rows === 0 ? t('dataTable.cutNone') : loads.total !== null && loads.total > rows ? t('dataTable.cutOf', { shown, total: plainNumber(loads.total) }) : t('dataTable.cut', { shown })}</span>
      {loads.retry !== null && <IconButton icon="reset" small name={t('dataTable.readRest')} context="" onClick={loads.retry} />}
    </p>
  );
}

export function UnreadNote({ unread }: { unread: { names: readonly string[]; retry: () => void } | null }) {
  const t = useT();
  if (unread === null) return null;
  return (
    <p className="data-table-note" role="status">
      <StatusWarnGlyph size={16} />
      <span>{t('dataTable.unread', { columns: unread.names.join(', ') })}</span>
      <IconButton icon="reset" small name={t('dataTable.readAgain')} context="" onClick={unread.retry} />
    </p>
  );
}
