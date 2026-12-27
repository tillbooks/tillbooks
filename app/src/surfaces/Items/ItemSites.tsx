/**
 * D00 slice G3 (US-D00.44, .45, .46, .53): the item page's "Lager" block, one row per warehouse with that warehouse's
 * stock type, purchase block and negative-stock rule. Drawn only while `items.site_records` is on (D278: a book
 * with the key off sees nothing here; `item_site_list` answers `siteRecords: 'off'`). An empty choice means "as the
 * item" (or "as the company" for negative stock), so a person sees what applies without typing. Each change is one
 * `item_site_set` (its own key); a refusal shows its own words (for example `stock_type_in_use`).
 *
 * Two icons per row, their words on hover (DESIGN.md, low cognitive load): «Planung» opens the warehouse's planning
 * fields (US-D00.45) below the row, each empty field showing the value that applies and where it comes from
 * (`item_resolve`); «Auf Lager übertragen» (US-D00.53) opens the other warehouses with the planned outcome of a dry
 * run, and one button copies the row into the ticked ones through `item_copy_to_sites`.
 */
import { Fragment, useEffect, useRef, useState, type InputHTMLAttributes } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { RECORD, wasLost } from '../../lib/desk';
import type { Seen } from '../../lib/typed';
import { notRead, useBeside, useDesk, useDeskNow, useDeskRead, usePut } from '../../lib/useDesk';
import { useT } from '../../i18n';
import { useCan, CAP } from '../../lib/capabilities';
import { Select, type SelectOption } from '../../components/Select';
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { ErrorBanner, refusalText } from '../../components/states';
import { ALLOW_NEGATIVE_VALUES, BLOCK_LEVELS, SITE_STOCK_TYPES } from './model';

interface Warehouse {
  id: string;
  name: string;
  active: boolean;
}

type SiteField = 'stockType' | 'purchaseBlock' | 'allowNegative';

/** The planning fields of US-D00.45 the row edits: exactly the ones the engine reads. */
const NUMBER_FIELDS = ['reorderPointQty', 'minOrderQty', 'safetyStockQty', 'leadTimeDays'] as const;
type PlanField = (typeof NUMBER_FIELDS)[number] | 'preferredSupplierId' | 'defaultLocationId';
/** What a warehouse holds of the item; null is «as the item» or nothing. */
type SiteRow = Record<SiteField | PlanField, string | number | null>;
const PLAN_FIELDS: readonly PlanField[] = ['preferredSupplierId', 'defaultLocationId', ...NUMBER_FIELDS];
const SITE_FIELDS: readonly SiteField[] = ['stockType', 'purchaseBlock', 'allowNegative'];

interface Resolved {
  value: string | number | null;
  source: 'Lager' | 'Firma';
}

interface CopyTarget {
  id: string;
  outcome: 'created' | 'updated' | 'unchanged' | 'refused';
  error?: string;
}

const rec = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
const valueOrNull = (v: unknown): string | number | null => (typeof v === 'string' || typeof v === 'number' ? v : null);
const siteOf = (s: Record<string, unknown>): SiteRow => Object.fromEntries([...SITE_FIELDS, ...PLAN_FIELDS].map((f) => [f, valueOrNull(s[f])])) as SiteRow;
const EMPTY = siteOf({});

/** A value that was not stored, and why: the field shows again what is. A number somebody else changed meanwhile stays in its box, and the words name the one that stands. */
type NotStored = Readonly<Record<string, string | ((now: string) => string)>>;
const textOf = (why: string | ((now: string) => string) | undefined): string | undefined => (typeof why === 'function' ? why('') : why);

/**
 * The rows are read for the version of the item's desk, and every value goes over it with what the person saw (`Desk.put`), whichever
 * page holds this block. What is open stays open.
 */
export function ItemSites({ workspaceId, itemId, unit = '' }: { workspaceId: string; itemId: string; /** What its quantities are counted in, as the page says it. */ unit?: string }) {
  const t = useT();
  const client = useClient();
  const canEdit = useCan(CAP.manageMasterData);
  const desk = useDesk('item', itemId, workspaceId);
  const put = usePut(desk);
  useDeskNow(desk);
  const [not, setNot] = useState<NotStored>({});
  const [planOpen, setPlanOpen] = useState<string | null>(null);
  const planNow = useRef(planOpen);
  planNow.current = planOpen;
  const [copyOpen, setCopyOpen] = useState<string | null>(null);

  const { value, error: stale, again } = useDeskRead<{ on: false } | { on: true; warehouses: Warehouse[]; sites: Record<string, SiteRow> }>(desk, JSON.stringify(['item_site_list', itemId]), async () => {
    const list = await client.call('item_site_list', { workspaceId, itemId });
    if (isErr(list.body)) return list.body;
    const body = list.body as { siteRecords?: unknown; sites?: unknown };
    if (body.siteRecords !== 'on') return { on: false };
    const wh = await client.call('warehouse_list', { workspaceId });
    if (isErr(wh.body)) return wh.body;
    const warehouses = rec((wh.body as { warehouses?: unknown }).warehouses)
      .map((w) => ({ id: String(w.id ?? ''), name: String(w.name ?? w.code ?? ''), active: w.active !== false }))
      .filter((w) => w.id !== '');
    return { on: true, warehouses, sites: Object.fromEntries(rec(body.sites).map((s) => [String(s.warehouseId ?? ''), siteOf(s)])) };
  }, true, (part) => part !== 'item');

  if (value === null || !value.on) return null;
  const { warehouses, sites } = value;

  /** What stands on the page for a warehouse: what is stored, and over it what is on its way. */
  const rowOf = (id: string): SiteRow => desk.typed.over(id, sites[id] ?? EMPTY);
  const look = (id: string): Seen => desk.typed.seen(id, rowOf(id));
  /** `words`: what was typed, as the page says it. */
  /** Answers whether somebody else's value stands there now. */
  const save = async (w: Warehouse, field: SiteField | PlanField, to: string | number | null, seen: Seen, words: string): Promise<boolean> => {
    const mine = `${w.id} ${field}`;
    const plan = (PLAN_FIELDS as readonly string[]).includes(field);
    const say = (why: NotStored[string] | null) => setNot(({ [mine]: _, ...rest }) => (why === null ? rest : { ...rest, [mine]: why }));
    // Without an answer nobody knows whether it was stored: only a refusal says that it was not.
    const value = words === '' ? '–' : words;
    const why = (e: Err) => (wasLost(e) || e.error === 'read_again' ? refusalText(t, e) : e.error === 'value_changed' ? t('item.sites.changed', { value }) : t('item.sites.notStored', { value, why: refusalText(t, e) }));
    say(null);
    const { refused } = await put({
      name: `${w.name}, ${t(plan ? `item.sites.field.${field}` : `item.sites.${field}`)}`,
      why,
      stands: () => !plan || planNow.current === w.id,
      values: { [field]: to },
      seen: { ...seen, values: { [field]: seen.values[field] ?? null } },
      store: async ({ key, send, expected }) => {
        const res = await send('item_site_set', { itemId, warehouseId: w.id, [field]: to, expected, idempotencyKey: key });
        return isErr(res as Err) ? (res as Err) : null;
      },
    });
    if (refused === null) return false;
    const changed = refused.error === 'value_changed';
    say(changed && (NUMBER_FIELDS as readonly string[]).includes(field) ? (now) => t('item.sites.standsNow', { now: now === '' ? '–' : now }) : why(refused));
    return changed;
  };

  const shown = warehouses.filter((w) => w.active || sites[w.id] !== undefined);
  return (
    <section className="item-sites" aria-label={t('item.sites.title')} data-testid="item-sites">
      <h3>{t('item.sites.title')}</h3>
      {stale !== null && <ErrorBanner error={stale} context="read" onRetry={again} />}
      {shown.length === 0 ? (
        <p>{t('item.sites.empty')}</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th scope="col">{t('item.sites.warehouse')}</th>
              <th scope="col">{t('item.sites.stockType')}</th>
              <th scope="col">{t('item.sites.purchaseBlock')}</th>
              <th scope="col">{t('item.sites.allowNegative')}</th>
              <th scope="col">
                <span className="visually-hidden">{t('item.rowActions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((w) => {
              const row = rowOf(w.id);
              const choice = (field: SiteField, options: SelectOption[]) => (
                <td data-label={t(`item.sites.${field}`)}>
                  <Select
                    value={String(row[field] ?? '')}
                    onChange={(value) => void save(w, field, value === '' ? null : value, look(w.id), options.find((o) => o.value === value)?.label ?? value)}
                    options={options}
                    ariaLabel={`${t(`item.sites.${field}`)} ${w.name}`}
                    disabled={!canEdit}
                    invalid={not[`${w.id} ${field}`] !== undefined}
                  />
                  <Why text={textOf(not[`${w.id} ${field}`])} />
                </td>
              );
              return (
                <Fragment key={w.id}>
                  <tr data-testid={`item-site-${w.id}`}>
                    <th scope="row">{w.name}</th>
                    {choice('stockType', [{ value: '', label: t('item.siteStockType.asItem') }, ...SITE_STOCK_TYPES.map((v) => ({ value: v, label: t(`item.siteStockType.${v}`) }))])}
                    {choice('purchaseBlock', [{ value: '', label: t('item.siteBlock.asItem') }, ...BLOCK_LEVELS.map((v) => ({ value: v, label: t(`item.siteBlock.${v}`) }))])}
                    {choice('allowNegative', [{ value: '', label: t('item.allowNegative.inherit') }, ...ALLOW_NEGATIVE_VALUES.filter((v) => v !== 'inherit').map((v) => ({ value: v, label: t(`item.allowNegative.${v}`) }))])}
                    <td className="item-sites__actions">
                      <IconButton
                        icon="edit"
                        small
                        name={t('item.sites.plan')}
                        context={w.name}
                        aria-expanded={planOpen === w.id}
                        onClick={() => setPlanOpen((open) => (open === w.id ? null : w.id))}
                      />
                      {sites[w.id] !== undefined && canEdit && (
                        <IconButton
                          icon="copy"
                          small
                          name={t('item.sites.copy')}
                          context={w.name}
                          aria-expanded={copyOpen === w.id}
                          onClick={() => setCopyOpen((open) => (open === w.id ? null : w.id))}
                        />
                      )}
                    </td>
                  </tr>
                  {planOpen === w.id && (
                    <tr className="item-sites__open" data-testid={`item-site-plan-${w.id}`}>
                      <td colSpan={5}>
                        <SitePlan
                          workspaceId={workspaceId}
                          itemId={itemId}
                          warehouse={w}
                          row={row}
                          disabled={!canEdit}
                          not={Object.fromEntries(PLAN_FIELDS.map((f) => [f, not[`${w.id} ${f}`]]))}
                          look={() => look(w.id)}
                          unit={unit}
                          onSave={(field, value, seen, words) => save(w, field, value, seen, words)}
                          onBack={(field) => setNot(({ [`${w.id} ${field}`]: _, ...rest }) => rest)}
                        />
                      </td>
                    </tr>
                  )}
                  {copyOpen === w.id && sites[w.id] !== undefined && (
                    <tr className="item-sites__open" data-testid={`item-site-copy-${w.id}`}>
                      <td colSpan={5}>
                        <SiteCopy
                          workspaceId={workspaceId}
                          itemId={itemId}
                          from={w}
                          rows={sites}
                          others={shown.filter((o) => o.id !== w.id && o.active)}
                          onDone={() => setCopyOpen(null)}
                        />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Why({ text }: { text: string | undefined }) {
  return text === undefined ? null : (
    <p className="field-error" role="alert">
      {text}
    </p>
  );
}

/**
 * One planning number (its `Field` names it): it shows what stands until somebody types, and stores only what was typed. When somebody
 * else stored another one meanwhile, what was typed stays in the box beside the words that say so, and only `Enter` puts it over theirs:
 * the same as a field of the item (`page/InPlace.tsx`).
 */
function PlanInput({ label, why, stored, look, onSave, onBack, ...named }: { label: string; why: NotStored[string] | undefined; stored: string; look: () => Seen; onSave: (text: string, seen: Seen) => Promise<boolean>; onBack: () => void } & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'onBlur' | 'type'>) {
  const t = useT();
  /** What is being typed, and what stood there when that began. `kept`: it was refused, for somebody else's value stands. */
  const [draft, setDraft] = useState<{ text: string; over: string; seen: Seen; kept?: true } | null>(null);
  const newest = useRef({ stored, look });
  newest.current = { stored, look };
  const store = async ({ text: typed, over, seen, kept }: NonNullable<typeof draft>) => {
    const text = typed.trim();
    setDraft(null);
    // Over a value that was said, it rests on that one.
    const [was, saw] = kept === true ? [stored, look()] : [over, seen];
    if (text === was || (text !== '' && Number(text) === Number(was || NaN))) {
      if (kept === true) onBack();
      return;
    }
    if (await onSave(text, saw)) setDraft((next) => next ?? { text, over: newest.current.stored, seen: newest.current.look(), kept: true });
  };
  const said =
    typeof why !== 'function' ? why : (
      <>
        {why(stored)}{' '}
        {draft?.kept !== true ? null : (
          <button type="button" className="btn btn--secondary btn--sm ip__replace" onMouseDown={(e) => e.preventDefault()} onClick={() => void store(draft)}>
            {t('itemPage.replace')}
          </button>
        )}
      </>
    );
  return (
    <Field label={label} size="code" error={said}>
      <input
        {...named}
        type="number"
        min={0}
        step={1}
        inputMode="numeric"
        value={draft?.text ?? stored}
        onChange={(e) => {
          const text = e.currentTarget.value;
          setDraft((was) => ({ over: stored, seen: look(), ...was, text }));
        }}
        onKeyDown={(e) => {
          if (draft === null) return;
          if (e.key === 'Enter') void store(draft);
          if (e.key !== 'Escape') return;
          e.stopPropagation();
          setDraft(null);
          if (draft.kept === true) onBack();
        }}
        onBlur={() => {
          if (draft !== null && draft.kept !== true) void store(draft);
        }}
      />
    </Field>
  );
}

/** US-D00.45: the planning fields of one warehouse row; an empty field shows what applies and its source. */
function SitePlan({
  workspaceId,
  itemId,
  warehouse,
  row,
  disabled,
  not,
  unit,
  look,
  onSave,
  onBack,
}: {
  workspaceId: string;
  itemId: string;
  warehouse: Warehouse;
  row: SiteRow;
  disabled: boolean;
  not: Partial<Record<PlanField, NotStored[string] | undefined>>;
  unit: string;
  look: () => Seen;
  onSave: (field: PlanField, value: string | number | null, seen: Seen, words: string) => Promise<boolean>;
  /** What was refused is given up: what stands is right. */
  onBack: (field: PlanField) => void;
}) {
  const t = useT();
  const client = useClient();
  const desk = useDesk('item', itemId, workspaceId);
  const { value, error, again } = useDeskRead(desk, JSON.stringify(['item_resolve', itemId, warehouse.id]), async () => {
    const [res, con, loc] = await Promise.all([
      client.call('item_resolve', { workspaceId, itemId, warehouseId: warehouse.id }),
      client.call('list_contacts', { workspaceId }),
      client.call('location_list', { workspaceId, warehouseId: warehouse.id, active: true }),
    ]);
    const missed = [res.body, con.body, loc.body].find((b): b is Err => isErr(b) && notRead(b));
    if (missed !== undefined) return missed;
    const resolved: Partial<Record<PlanField, Resolved>> = {};
    if (!isErr(res.body)) {
      const body = res.body as Record<string, unknown>;
      for (const f of PLAN_FIELDS) {
        const v = body[f] as { value?: unknown; source?: unknown } | undefined;
        if (v !== undefined) resolved[f] = { value: valueOrNull(v.value), source: v.source === 'Lager' ? 'Lager' : 'Firma' };
      }
    }
    return {
      resolved,
      vendors: (isErr(con.body) ? [] : rec((con.body as { contacts?: unknown }).contacts))
        .filter((c) => c.partyRole === 'vendor' || c.partyRole === 'both')
        .map((c) => ({ id: String(c.id ?? ''), name: String(c.name ?? '') })),
      locations: (isErr(loc.body) ? [] : rec((loc.body as { locations?: unknown }).locations)).map((l) => ({ id: String(l.id ?? ''), name: String(l.name ?? l.code ?? '') })),
    };
  });
  const { resolved, vendors, locations } = value ?? { resolved: {} as Partial<Record<PlanField, Resolved>>, vendors: [], locations: [] };

  /** The greyed value that applies when the field is empty, with where it comes from. */
  const fallback = (f: PlanField, label?: (v: string | number) => string): string => {
    const r = resolved[f];
    if (r === undefined || r.value === null || row[f] !== null) return '';
    const shown = label !== undefined ? label(r.value) : String(r.value);
    return `${shown} (${t(`item.sites.source.${r.source}`)})`;
  };
  const vendorName = (id: string | number) => vendors.find((v) => v.id === id)?.name ?? t('itemPage.unread');
  const locationName = (id: string | number) => locations.find((l) => l.id === id)?.name ?? t('itemPage.unread');

  /** A name to choose. One that stands but is not in the list keeps its place, instead of looking like none. */
  const name = (field: 'preferredSupplierId' | 'defaultLocationId', list: readonly { id: string; name: string }[], nameOf: (id: string | number) => string) => {
    const now = String(row[field] ?? '');
    const options = [{ value: '', label: fallback(field, nameOf) || t('item.sites.none') }, ...list.map((x) => ({ value: x.id, label: x.name })), ...(now === '' || list.some((x) => x.id === now) ? [] : [{ value: now, label: value === null ? '…' : nameOf(now) }])];
    return (
      <Field label={t(`item.sites.field.${field}`)} error={textOf(not[field])}>
        <Select
          value={now}
          onChange={(to) => void onSave(field, to === '' ? null : to, look(), options.find((o) => o.value === to)?.label ?? '')}
          options={options}
          ariaLabel={`${t(`item.sites.field.${field}`)} ${warehouse.name}`}
          disabled={disabled}
        />
      </Field>
    );
  };

  return (
    <div className="item-sites__plan" role="group" aria-label={`${t('item.sites.plan')} ${warehouse.name}`}>
      {error !== null && <ErrorBanner error={error} context="read" onRetry={again} />}
      {name('preferredSupplierId', vendors, vendorName)}
      {name('defaultLocationId', locations, locationName)}
      {NUMBER_FIELDS.map((f) => {
        const label = t(`item.sites.field.${f}`);
        return (
          <PlanInput
            key={f}
            label={unit === '' || f === 'leadTimeDays' ? label : `${label} (${unit})`}
            why={not[f]}
            stored={String(row[f] ?? '')}
            placeholder={fallback(f)}
            disabled={disabled}
            look={look}
            onSave={(text, seen) => onSave(f, text === '' ? null : Number(text), seen, text)}
            onBack={() => onBack(f)}
          />
        );
      })}
    </div>
  );
}

/** US-D00.53: copy one warehouse's row into the ticked others; the dry run shows each target's outcome first, and again whenever a row changes. */
function SiteCopy({
  workspaceId,
  itemId,
  from,
  rows,
  others,
  onDone,
}: {
  workspaceId: string;
  itemId: string;
  from: Warehouse;
  /** The stored rows: the copy takes them, and nothing that is still being typed. */
  rows: Readonly<Record<string, SiteRow>>;
  others: Warehouse[];
  onDone: () => void;
}) {
  const t = useT();
  const client = useClient();
  const desk = useDesk('item', itemId, workspaceId);
  const beside = useBeside(desk);
  /** What the copy would do, and with which source it was asked. */
  const [plan, setPlan] = useState<{ question: string; source: Seen; targets: Record<string, CopyTarget> } | null>(null);
  /** Those a person took out. */
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);

  const ids = others.map((o) => o.id);
  const question = JSON.stringify([ids, rows[from.id], ids.map((id) => rows[id] ?? null)]);
  const asked = useRef({ ids, source: rows[from.id] ?? EMPTY });
  asked.current = { ids, source: rows[from.id] ?? EMPTY };
  useEffect(() => {
    let live = true;
    void (async () => {
      const { ids: warehouseIds, source } = asked.current;
      if (warehouseIds.length === 0) return;
      const seen = desk.typed.seen(from.id, source);
      const res = await client.call('item_copy_to_sites', { workspaceId, itemId, fromWarehouseId: from.id, warehouseIds, dryRun: true, idempotencyKey: crypto.randomUUID() });
      if (!live) return;
      if (isErr(res.body)) {
        setError(res.body);
        return;
      }
      const targets = rec((res.body as { targets?: unknown }).targets) as unknown as CopyTarget[];
      setPlan({ question, source: seen, targets: Object.fromEntries(targets.map((x) => [x.id, x])) });
    })();
    return () => {
      live = false;
    };
  }, [client, desk, workspaceId, itemId, from.id, question]);

  const possible = (id: string) => ['created', 'updated'].includes(plan?.targets[id]?.outcome ?? '');
  const ticked = ids.filter((id) => possible(id) && !off.has(id));
  /** An answer to older rows says nothing about what the copy does now. */
  const current = plan !== null && plan.question === question;

  const apply = async () => {
    if (plan === null) return;
    setBusy(true);
    setError(null);
    let targets: CopyTarget[] = [];
    // Copying again leaves the same, so a lost answer needs no key kept: the next preview says what is still to do.
    const end = await beside({
      name: `${t('item.sites.copy')}, ${from.name}`,
      why: (e) => refusalText(t, e),
      order: RECORD,
      act: async ({ key, send }) => {
        const res = await send('item_copy_to_sites', { itemId, fromWarehouseId: from.id, warehouseIds: ticked, expected: plan.source.values, idempotencyKey: key });
        if (isErr(res as Err)) return { refused: res as Err };
        targets = rec((res as { targets?: unknown }).targets) as unknown as CopyTarget[];
        return { done: null };
      },
    });
    setBusy(false);
    if ('refused' in end) {
      setError(end.refused);
      return;
    }
    if (targets.some((x) => x.outcome === 'refused')) {
      setPlan((was) => (was === null ? was : { ...was, targets: { ...was.targets, ...Object.fromEntries(targets.map((x) => [x.id, x])) } }));
      return;
    }
    onDone();
  };

  if (others.length === 0) return <p>{t('item.sites.copyNone')}</p>;
  return (
    <div className="item-sites__copy" role="group" aria-label={`${t('item.sites.copy')} ${from.name}`}>
      <ul className="item-sites__targets">
        {others.map((o) => {
          const target = plan?.targets[o.id];
          return (
            <li key={o.id}>
              <label>
                <input
                  type="checkbox"
                  checked={ticked.includes(o.id)}
                  disabled={busy || !possible(o.id)}
                  onChange={(e) => {
                    const checked = e.currentTarget.checked;
                    setOff((was) => new Set(checked ? [...was].filter((id) => id !== o.id) : [...was, o.id]));
                  }}
                />{' '}
                {o.name}
              </label>{' '}
              {target !== undefined && (
                <span className="item-sites__outcome" data-testid={`item-site-copy-outcome-${o.id}`}>
                  {target.outcome === 'refused' ? refusalText(t, target.error ?? 'refused', { own: 'errors' }) : t(`item.sites.outcome.${target.outcome}`)}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      <button type="button" className="btn" disabled={busy || !current || ticked.length === 0} onClick={() => void apply()}>
        {t('item.sites.copyApply')}
      </button>
      {error !== null && <ErrorBanner error={error} />}
    </div>
  );
}
