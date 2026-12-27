import { useCallback } from 'react';

import { useWorkspaceId } from '../../../../app/workspace';
import { useAllRows, type AllRows, type RowPage } from '../../../../components/TableList';
import { isErr, type Err } from '../../../../lib/client';
import { useClient } from '../../../../lib/client-context';
import { notRead, useDeskRead, useKeptRows } from '../../../../lib/useDesk';
import { useItemRoom } from '../parts/ItemRoom';

export interface Move {
  id: string;
  day: string;
  type: string;
  qty: number;
  locationId: string;
  lotId: string | null;
  serialId: string | null;
  docType: string | null;
  docId: string | null;
  text: string | null;
  /** The two halves of one transfer carry the same group. */
  group: string | null;
  after: number | null;
}

const PAGE = 500;

/** Every movement of the item (or of one lot at one place), newest first. `version` reads them again after a write; what stood stays until then. */
export function useMoves(itemId: string, version: unknown, at?: { locationId: string; lotId: string | null; serialId: string | null }): AllRows<Move> & { failed: Err | null } {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const locationId = at?.locationId;
  const lotId = at?.lotId ?? undefined;
  const serialId = at?.serialId ?? undefined;
  const read = useCallback(
    async ({ offset }: { offset: number }): Promise<RowPage<Move> | Err> => {
      void version;
      const res = await client.call('inventory_movement_list', {
        workspaceId,
        itemId,
        ...(locationId === undefined ? {} : { locationId }),
        ...(lotId === undefined ? {} : { lotId }),
        ...(serialId === undefined ? {} : { serialId }),
        limit: PAGE,
        offset,
      });
      if (isErr(res.body)) return res.body;
      const body = res.body as unknown as { items?: Record<string, unknown>[]; total?: number };
      return {
        total: body.total ?? 0,
        rows: (body.items ?? []).map((m) => ({
          id: String(m.id),
          day: String(m.effectiveDate ?? '').slice(0, 10),
          type: String(m.movementType ?? ''),
          qty: Number(m.qty ?? 0),
          locationId: String(m.locationId ?? ''),
          lotId: typeof m.lotId === 'string' ? m.lotId : null,
          serialId: typeof m.serialId === 'string' ? m.serialId : null,
          docType: typeof m.sourceDocumentType === 'string' ? m.sourceDocumentType : null,
          docId: typeof m.sourceDocumentId === 'string' ? m.sourceDocumentId : null,
          text: typeof m.description === 'string' && m.description !== '' ? m.description : null,
          group: typeof m.transferGroupId === 'string' ? m.transferGroupId : null,
          after: typeof m.runningBalance === 'number' ? m.runningBalance : null,
        })),
      };
    },
    [client, workspaceId, itemId, version, locationId, lotId, serialId],
  );
  return useKeptRows(useAllRows(workspaceId === null ? null : read));
}

export interface Receipt {
  number: string;
  supplier: string;
}

/** Names that stand beside the movements, read for the version; `failed`: they could not be read (again), what stood stays. */
export interface Names<T> {
  names: T;
  failed: Err | null;
}
function useNames<T>(question: unknown[] | null, none: T, ask: () => Promise<T | Err>): Names<T> {
  const { desk } = useItemRoom();
  const { value, error } = useDeskRead<{ names: T }>(desk, question === null ? null : JSON.stringify(question), async () => {
    const names = await ask();
    return isErr(names as Err) ? (names as Err) : { names: names as T };
  }, false);
  return { names: value === null ? none : value.names, failed: error !== null && notRead(error) ? error : null };
}

const NO_RECEIPTS: ReadonlyMap<string, Receipt> = new Map();
/** The receipts by id: a movement and goods in inspection name their receipt by id only. Read when somebody asks for one. */
export function useReceipts(wanted: boolean): Names<ReadonlyMap<string, Receipt>> {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  return useNames(wanted && workspaceId !== null ? ['receipts'] : null, NO_RECEIPTS, async () => {
    const res = await client.call('goods_receipt_list', { workspaceId });
    if (isErr(res.body)) return res.body;
    const list = (res.body as { goodsReceipts?: unknown }).goodsReceipts;
    return new Map((Array.isArray(list) ? (list as { id: string; number: string; supplierName?: string | null }[]) : []).map((r) => [r.id, { number: r.number, supplier: r.supplierName ?? '' }]));
  });
}

const NO_REASONS: ReadonlyMap<string, string> = new Map();
/** Why somebody corrected the stock, by the movement it made: the reason and the note, in the person's own words. */
export function useReasons(itemId: string, wanted: boolean): Names<ReadonlyMap<string, string>> {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  return useNames(wanted && workspaceId !== null ? ['reasons', itemId] : null, NO_REASONS, async () => {
    const res = await client.call('inventory_adjust_list', { workspaceId, itemId, limit: PAGE });
    if (isErr(res.body)) return res.body;
    const list = (res.body as { items?: unknown }).items;
    return new Map((Array.isArray(list) ? (list as { movementId?: string | null; reasonName?: string | null; note?: string | null }[]) : []).flatMap((a) => (typeof a.movementId === 'string' ? [[a.movementId, [a.reasonName, a.note].filter((x) => typeof x === 'string' && x !== '').join(', ')] as const] : [])));
  });
}

/** Where the other half of a transfer lies: `out` the place it left, `in` the place it came to, by transfer. */
export type Partners = ReadonlyMap<string, { in?: string; out?: string }>;
export function partnersIn(moves: readonly Pick<Move, 'group' | 'type' | 'locationId'>[]): Partners {
  const map = new Map<string, { in?: string; out?: string }>();
  for (const m of moves) if (m.group !== null) map.set(m.group, { ...map.get(m.group), [m.type === 'transfer_in' ? 'in' : 'out']: m.locationId });
  return map;
}

const NO_PARTNERS: Partners = new Map();
/** A list of one place holds one half of every transfer: the other halves are read once, when there is one. */
export function useTransfers(itemId: string, wanted: boolean): Names<Partners> {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  return useNames(wanted && workspaceId !== null ? ['transfers', itemId] : null, NO_PARTNERS, async () => {
    const rows: Pick<Move, 'group' | 'type' | 'locationId'>[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const res = await client.call('inventory_movement_list', { workspaceId, itemId, movementType: ['transfer_in', 'transfer_out'], limit: PAGE, offset });
      if (isErr(res.body)) return res.body;
      const items = (res.body as { items?: { transferGroupId?: string | null; movementType: string; locationId: string }[] }).items ?? [];
      rows.push(...items.map((m) => ({ group: m.transferGroupId ?? null, type: m.movementType, locationId: m.locationId })));
      if (items.length < PAGE) return partnersIn(rows);
    }
  });
}
