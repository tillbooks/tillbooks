/**
 * D236 ek-io-export and ek-io-import: the export menu of the purchase orders (orders, lines, receipts,
 * open quantities, each a CSV from `po_export`) and, with `purchasing.po_import` on, the PO import
 * (`po_import`, preview then apply). Self-contained, mounted with one line in the Einkauf header.
 */
import { useClient } from '../../../lib/client-context';
import { isErr } from '../../../lib/client';
import { useWorkspaceId } from '../../../app/workspace';
import { useT } from '../../../i18n';
import { OverflowMenu } from '../../../components/OverflowMenu';
import { downloadCsv } from '../../../lib/csv';
import { CsvImport, useSetting } from './shared';

const TABLES = ['orders', 'lines', 'receipts', 'open'] as const;

export function PurchasingIo({ canWrite, onImported }: { canWrite: boolean; onImported?: () => void }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const importOn = useSetting('purchasing.po_import') === 'on';

  const exportTable = async (table: (typeof TABLES)[number]) => {
    if (workspaceId === null) return;
    const res = await client.call('po_export', { workspaceId, table });
    if (!isErr(res.body)) {
      const body = res.body as { filename?: string; csv?: string };
      if (typeof body.csv === 'string') downloadCsv(body.filename ?? `bestellungen-${table}.csv`, body.csv);
    }
  };

  return (
    <span className="sup-io">
      <OverflowMenu label={t('sup.io.export')} items={TABLES.map((table) => ({ key: table, label: t(`sup.io.table.${table}`), onSelect: () => void exportTable(table) }))} />
      {canWrite && importOn && <CsvImport verb="po_import" label={t('sup.io.import')} onDone={() => onImported?.()} />}
    </span>
  );
}

export default PurchasingIo;
