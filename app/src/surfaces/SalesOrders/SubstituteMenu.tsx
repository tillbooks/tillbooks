/**
 * D03 US-D03.42: what else can be sold instead of the item of an order line, each with what is free of it today. Nothing is
 * swapped by itself: a person takes the other item, and the line is priced as every line. No other item, no control.
 */
import { useEffect, useState } from 'react';
import { OverflowMenu } from '../../components/OverflowMenu';
import { useT } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';

interface Other {
  itemId: string;
  name: string;
  unit?: string | null;
  free: number | null;
}

export function SubstituteMenu({ workspaceId, itemId, onPick }: { workspaceId: string; itemId: string; onPick: (itemId: string) => void }) {
  const t = useT();
  const client = useClient();
  const [read, setRead] = useState<{ of: string; item: Other; others: Other[] }>();
  useEffect(() => {
    let live = true;
    if (itemId === '') return;
    void client.call('item_substitute_list', { workspaceId, itemId }).then((res) => {
      if (!live || isErr(res.body)) return;
      const { item, substitutes } = res.body as unknown as { item: Other; substitutes: Other[] };
      setRead({ of: itemId, item, others: substitutes });
    });
    return () => {
      live = false;
    };
  }, [client, itemId, workspaceId]);
  if (read === undefined || read.of !== itemId || read.others.length === 0) return null;
  const free = (o: Other): string | undefined => (o.free === null ? undefined : t('so.substitute.free', { free: o.free, unit: o.unit || t('so.field.piece') }));
  const own = free(read.item);
  return (
    <OverflowMenu
      label={t('so.substitute.for', { name: read.item.name })}
      triggerLabel={t('so.substitute.short')}
      triggerClassName="btn btn--ghost"
      tooltip={own === undefined ? read.item.name : `${read.item.name}: ${own}`}
      items={read.others.map((o) => {
        const detail = free(o);
        return { key: o.itemId, label: o.name, ...(detail === undefined ? {} : { detail }), onSelect: () => onPick(o.itemId) };
      })}
    />
  );
}
