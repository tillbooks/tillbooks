/**
 * D342 point 7 (bills-saved): the rule by which a payment run is put together, saved by name. Choosing one shows the
 * bills the engine finds for it today (`payable_selection`) and ticks those a run takes; nothing is ticked on load.
 * What the list shows is saved with the same icon and field as a view of the bills list.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useT } from '../../i18n';
import { IconButton } from '../../components/IconButton';
import { SavedViewPicker, type SavedViewDto } from '../Customization/SavedViewPicker';
import type { PayableFilter } from './model';

const KIND = 'payable_item';
const DAYS = { overdue: -1, today: 0, days7: 7, days30: 30 } as const;

/** The filter of the page as the fields `payable_selection` reads; empty when nothing is narrowed. */
export function ruleOfFilter(filter: PayableFilter, search: string): Record<string, unknown> {
  return {
    ...(filter.due === null ? {} : { dueWithinDays: DAYS[filter.due] }),
    ...(filter.vendorId === null ? {} : { vendorIds: [filter.vendorId] }),
    ...(filter.currency === null ? {} : { currency: filter.currency }),
    ...(search.trim() === '' ? {} : { q: search.trim() }),
  };
}

const ids = (raw: unknown): string[] => (Array.isArray(raw) ? (raw as { billId: string }[]).map((b) => b.billId) : []);

/**
 * The saved rules and the chosen one. `found` is what it finds, or null while none is chosen. It is read again whenever
 * the open bills are (`basis`), so a new bill never stays hidden; only the choice itself ticks (`onPick`).
 */
export function useRunSelection(workspaceId: string | null, basis: unknown, onPick: (billIds: string[]) => void) {
  const client = useClient();
  const [views, setViews] = useState<SavedViewDto[]>([]);
  const [chosen, setChosen] = useState<string | null>(null);
  const [found, setFound] = useState<ReadonlySet<string> | null>(null);
  const [failure, setFailure] = useState<Err | null>(null);
  const tick = useRef(false);
  const seq = useRef(0);
  const pick = useRef(onPick);
  pick.current = onPick;

  const loadViews = useCallback(async () => {
    if (workspaceId === null) return;
    const response = await client.call('list_saved_views', { workspaceId, entityKind: KIND });
    const raw = isErr(response.body) ? [] : (response.body as { savedViews?: unknown }).savedViews;
    setViews(Array.isArray(raw) ? (raw as SavedViewDto[]) : []);
  }, [client, workspaceId]);

  useEffect(() => {
    setViews([]);
    setChosen(null);
    setFound(null);
    setFailure(null);
    void loadViews();
  }, [loadViews]);

  useEffect(() => {
    const mine = ++seq.current;
    if (workspaceId === null || chosen === null) return;
    void client.call('payable_selection', { workspaceId, savedViewId: chosen }).then((response) => {
      if (mine !== seq.current) return;
      if (isErr(response.body)) {
        setFailure(response.body);
        setChosen(null);
        setFound(null);
        return;
      }
      const answer = response.body as { items?: unknown; left?: unknown };
      const payable = ids(answer.items);
      setFound(new Set([...payable, ...ids(answer.left)]));
      if (tick.current) pick.current(payable);
      tick.current = false;
    });
  }, [client, workspaceId, chosen, basis]);

  const choose = useCallback((viewId: string | null, ticks = true) => {
    tick.current = ticks && viewId !== null;
    setFailure(null);
    setChosen(viewId);
    if (viewId === null) setFound(null);
  }, []);

  return { views, chosen, found, failure, choose, setFailure, loadViews };
}

export function RunSelection({
  workspaceId,
  state,
  rule,
  savable,
  onSaved,
}: {
  workspaceId: string;
  state: ReturnType<typeof useRunSelection>;
  /** What the page's own filter says now (`ruleOfFilter`). */
  rule: Record<string, unknown>;
  /** `false` while something narrows the list that a rule cannot hold: nothing is offered to save, an open field waits. */
  savable: boolean;
  onSaved: () => void;
}) {
  const t = useT();
  const client = useClient();
  const [name, setName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { views, chosen, choose, setFailure, loadViews } = state;
  const view = views.find((v) => v.viewId === chosen) ?? null;
  const narrowed = Object.keys(rule).length > 0;

  const save = async () => {
    // An empty rule would tick every payable bill.
    if (name === null || name.trim() === '' || !narrowed || !savable) return;
    setBusy(true);
    setFailure(null);
    const response = await client.call('create_saved_view', {
      workspaceId,
      entityKind: KIND,
      name: name.trim(),
      filters: { ...(view?.filters ?? {}), ...rule },
      idempotencyKey: crypto.randomUUID(),
    });
    setBusy(false);
    if (isErr(response.body)) {
      setFailure(response.body);
      return;
    }
    setName(null);
    await loadViews();
    const made = (response.body as { savedView?: { viewId?: unknown } }).savedView?.viewId;
    // The ticks stand as the person set them: saving a rule is no choice of bills.
    if (typeof made === 'string') choose(made, false);
    onSaved();
  };

  const remove = async () => {
    if (view === null) return;
    setBusy(true);
    const response = await client.call('delete_saved_view', { workspaceId, viewId: view.viewId, idempotencyKey: crypto.randomUUID() });
    setBusy(false);
    if (isErr(response.body)) {
      setFailure(response.body);
      return;
    }
    choose(null);
    await loadViews();
  };

  return (
    <div className="pay-cp-saved">
      {views.length > 0 && (
        <SavedViewPicker
          views={views}
          selected={chosen}
          label={t('pay.saved.label')}
          defaultOptionLabel={t('pay.saved.none')}
          personalGroupLabel={t('pay.saved.mine')}
          sharedGroupLabel={t('pay.saved.shared')}
          onSelect={(id) => choose(id)}
        />
      )}
      {!savable ? null : name !== null ? (
        <form
          className="pay-cp-saved"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <input className="field" aria-label={t('pay.saved.name')} placeholder={t('pay.saved.name')} value={name} maxLength={80} autoFocus onChange={(event) => setName(event.target.value)} />
          <button type="submit" className="btn btn--secondary" disabled={busy || !narrowed || name.trim() === ''}>
            {t('pay.saved.saveAction')}
          </button>
          <IconButton icon="close" small name={t('pay.saved.cancel')} context={t('pay.saved.save')} onClick={() => setName(null)} />
        </form>
      ) : (
        narrowed && <IconButton icon="add" small name={t('pay.saved.save')} context={t('pay.saved.saveContext')} onClick={() => setName('')} />
      )}
      {view !== null && !view.shared && (name === null || !savable) && (
        <IconButton icon="remove" small name={t('pay.saved.delete')} context={view.name} disabled={busy} onClick={() => void remove()} />
      )}
    </div>
  );
}
