/**
 * «+» after the last head (`DataTable addColumn`): the columns this list has and does not show, and the ones that have no room now.
 * Choosing one of those pins it, and either way the column stays while the list is on screen (`onAsk`). The gear orders them, hides them and takes the pin off.
 */
import { useT } from '../../i18n';
import { useRoomless, type ColumnLayoutApi } from '../../lib/columnLayout';
import { OverflowMenu } from '../OverflowMenu';

/** What «+» offers. Nothing: the list has no «+», and its head no empty cell for one. */
export function useColumnsToAdd(layout: ColumnLayoutApi | undefined) {
  const roomless = useRoomless(layout?.id ?? '');
  return layout === undefined ? [] : layout.entries.filter((entry) => !entry.on || roomless.has(entry.key));
}

export function AddColumn({ layout, onAsk }: { layout: ColumnLayoutApi; onAsk?: (key: string) => void }) {
  const t = useT();
  const more = useColumnsToAdd(layout);
  if (more.length === 0) return null;
  return <OverflowMenu className="table-add" icon="add" label={t('dataTable.addColumn')} tooltip={t('dataTable.addColumn')} align="start" dense items={more.map((entry) => ({ key: entry.key, label: entry.label, onSelect: () => {
    onAsk?.(entry.key);
    if (entry.on) layout.pin?.(entry.key, true);
    else layout.toggle(entry.key);
  } }))} />;
}
