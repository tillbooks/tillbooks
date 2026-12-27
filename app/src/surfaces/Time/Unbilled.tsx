/**
 * B02, the Unverrechnet panel and the WIP card, mounted on B01's `/time` route (spec §6: no new
 * Studio route, billing selection is a TIME decision so it lives with time; the invoice document is
 * A11's, so the CTA hands off to the existing `/documents` editor).
 *
 * A file DISJOINT from `Time.tsx` (B01's surface): B02 owns this component and mounts it with one
 * line in Time. It reads `billing_unbilled_preview` (grouped contact -> project -> phase, every value
 * round-once from the engine, P1: the panel renders exactly the numbers the tool returns) and
 * `billing_wip_report`. The Rechnungsentwurf-erstellen CTA is HIDDEN without `billing.generate` (spec
 * §6: never shown-then-rejected); the whole panel shows a lock state when even `billing.read` is
 * missing. One invoice, one debtor: the CTA enables only when the selection is a single contact.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate, formatMoney } from '../../i18n';
import { EmptyState, ErrorBanner, PermissionDenied, Skeleton, refusalText } from '../../components/states';
import { Status } from '../../components/Status';
import { DateField } from '../../components/DateField';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Select } from '../../components/Select';
import { Tabs } from '../../components/Tabs';
import { usePhone } from '../Projects/usePhone';
import { usePref } from '../../lib/prefs';
import { formatMinutes } from './model';
import './Unbilled.css';
import { bookDayOf } from '../../lib/bookDay';
import { documentHref } from '../../lib/addresses';

const newKey = () => crypto.randomUUID();

interface PreviewEntry {
  id: string;
  startedAt: string;
  minutes: number;
  /** D239 pj-bill-writedown: the minutes the entry bills (its split and rounding); absent from an older engine. */
  billedMinutes?: number;
  notes: string | null;
  valueRappen: number;
  /** Travel written on the entry (US-B01.29): an invoice from hours has no line for it. */
  travel?: { minutes: number; km: number; costMinor: number };
}
interface PreviewPhase {
  phaseId: string | null;
  subtotalRappen: number;
  entries: PreviewEntry[];
}
interface PreviewProject {
  projectId: string;
  currency?: string;
  subtotalRappen: number;
  phases: PreviewPhase[];
}
interface PreviewContact {
  contactId: string | null;
  currency: string | null;
  /** D239 pj-bill-currency: null when the contact's pile holds two currencies; read `totals` then. */
  subtotalRappen: number | null;
  totals?: CurrencyTotal[];
  projects: PreviewProject[];
}
interface CurrencyTotal {
  currency: string | null;
  totalRappen: number;
}
interface CreditHolding {
  creditNoteId: string;
  invoiceId: string;
  contactId: string | null;
  entryCount: number;
}
interface DraftHolding {
  invoiceId: string;
  contactId: string | null;
  currency: string;
  entryCount: number;
  valueRappen: number;
}
interface WipRow {
  projectId: string;
  contactId: string | null;
  currency: string | null;
  wipRappen: number;
  minutes: number;
  oldestEntryDate: string | null;
  oldestEntryAgeDays: number | null;
}

/** D239 pj-bill-currency: one total per currency, never a sum across them. An older engine sends one number. */
function totalsOf(raw: { totals?: unknown; totalRappen?: unknown }, fallbackCurrency: string | null): CurrencyTotal[] | null {
  if (Array.isArray(raw.totals)) return raw.totals as CurrencyTotal[];
  if (typeof raw.totalRappen === 'number') return [{ currency: fallbackCurrency, totalRappen: raw.totalRappen }];
  return null;
}
/** Two entries of one person at the same time (US-B01.19), as `billing_unbilled_preview` answers them. */
type OverlapPair = { entryIds: string[]; minutes: number; from: string; billedEntryId?: string };

function parseGroups(body: unknown): { groups: PreviewContact[]; totals: CurrencyTotal[]; drafts: DraftHolding[]; credited: CreditHolding[]; overlaps: OverlapPair[] } | null {
  const raw = body as { groups?: unknown; totals?: unknown; totalRappen?: unknown; drafts?: unknown; credited?: unknown; overlaps?: unknown };
  if (!Array.isArray(raw?.groups)) return null;
  const groups = raw.groups as PreviewContact[];
  const totals = totalsOf(raw, groups[0]?.currency ?? 'CHF');
  if (totals === null) return null;
  return {
    groups,
    totals,
    drafts: Array.isArray(raw.drafts) ? (raw.drafts as DraftHolding[]) : [],
    credited: Array.isArray(raw.credited) ? (raw.credited as CreditHolding[]) : [],
    overlaps: Array.isArray(raw.overlaps) ? (raw.overlaps as OverlapPair[]) : [],
  };
}
function parseWip(body: unknown): { rows: WipRow[]; totals: CurrencyTotal[] } | null {
  const raw = body as { rows?: unknown; totals?: unknown; totalRappen?: unknown };
  if (!Array.isArray(raw?.rows)) return null;
  const rows = raw.rows as WipRow[];
  const totals = totalsOf(raw, rows.find((r) => r.currency !== null)?.currency ?? 'CHF');
  if (totals === null) return null;
  return { rows, totals };
}

/** "CHF 1'200.00 · EUR 300.00": each currency on its own, never added. */
function totalsText(totals: readonly CurrencyTotal[]): string {
  if (totals.length === 0) return formatMoney(0, 'CHF');
  return totals.map((x) => formatMoney(x.totalRappen, x.currency ?? 'CHF')).join(' · ');
}

interface LabelMaps {
  projectRef: (id: string) => { code: string; name: string };
  contact: (id: string | null) => string;
}

/** `billing.group_by` (workspace, D239): how hours become invoice lines; chosen again per invoice in the draft bar (U4). */
const GROUP_BY = ['project', 'phase', 'activity', 'person', 'day', 'entry'] as const;

export function Unbilled({ embedded = false, onSummary }: { embedded?: boolean; onSummary?: (text: string | null) => void } = {}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const navigate = useNavigate();
  const { can } = useCapabilities();

  const canRead = can(CAP.billingRead);
  const canGenerate = can(CAP.billingGenerate);

  const [projectNames, setProjectNames] = useState<Map<string, { code: string; name: string }>>(new Map());
  const [contactNames, setContactNames] = useState<Map<string, string>>(new Map());
  const labels: LabelMaps = useMemo(
    () => ({
      projectRef: (id: string) => projectNames.get(id) ?? { code: '', name: t('billing.unknownProject') },
      contact: (id: string | null) => (id === null ? t('billing.noContact') : contactNames.get(id) || t('billing.noContact')),
    }),
    [projectNames, contactNames, t],
  );

  const [groups, setGroups] = useState<PreviewContact[]>([]);
  const [totals, setTotals] = useState<CurrencyTotal[]>([]);
  const [drafts, setDrafts] = useState<DraftHolding[]>([]);
  const [credited, setCredited] = useState<CreditHolding[]>([]);
  const [overlaps, setOverlaps] = useState<OverlapPair[]>([]);
  const [wip, setWip] = useState<WipRow[]>([]);
  // D239 pj-bill-period: the period the pile shows and bills (Swiss days); empty means everything open.
  const [fromDate, setFromDate] = useState<string | null>(null);
  const [throughDate, setThroughDate] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [entryContact, setEntryContact] = useState<Map<string, string | null>>(new Map());
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  // UI pass 25.11.2026 (pick A): the draft bar's "Positionen pro", the workspace default until the person picks.
  const [groupBy, setGroupBy] = useState<string>('project');
  const [held, setHeld] = useState<'open' | 'draft' | 'cred'>('open');
  const [pageGroup] = usePref<string>('billing.page_group');
  const [openProject, setOpenProject] = useState<string | null>(null);
  const phone = usePhone();

  const load = useCallback(async () => {
    if (workspaceId === null || !canRead) {
      setLoading(false);
      if (!canRead) setDenied(true);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const [preview, wipRes, projectList, contactList, settingsList] = await Promise.all([
      client.call('billing_unbilled_preview', {
        workspaceId,
        ...(fromDate !== null ? { fromDate } : {}),
        ...(throughDate !== null ? { throughDate } : {}),
      }),
      client.call('billing_wip_report', { workspaceId }),
      client.call('project_list', { workspaceId }),
      client.call('list_contacts', { workspaceId }),
      client.call('settings_list', { workspaceId }),
    ]);
    if (!isErr(settingsList.body)) {
      const rows = (settingsList.body as unknown as { settings?: { key: string; value: unknown }[] }).settings ?? [];
      const g = rows.find((r) => r.key === 'billing.group_by')?.value;
      if (typeof g === 'string' && (GROUP_BY as readonly string[]).includes(g)) setGroupBy(g);
    }
    if (!isErr(projectList.body)) {
      const raw = (projectList.body as { projects?: unknown }).projects;
      if (Array.isArray(raw)) {
        setProjectNames(
          new Map(
            raw
              .filter((p): p is { id: string; code?: string; name?: string } => p !== null && typeof p === 'object' && typeof (p as { id?: unknown }).id === 'string')
              .map((p) => [p.id, { code: p.code ?? '', name: p.name ?? '' }]),
          ),
        );
      }
    }
    if (!isErr(contactList.body)) {
      const raw = (contactList.body as { contacts?: unknown }).contacts;
      if (Array.isArray(raw)) {
        setContactNames(
          new Map(
            raw
              .filter((c): c is { id: string; name?: string } => c !== null && typeof c === 'object' && typeof (c as { id?: unknown }).id === 'string')
              .map((c) => [c.id, c.name ?? '']),
          ),
        );
      }
    }
    if (isErr(preview.body)) {
      if (preview.body.error === 'permission_denied' || preview.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseGroups(preview.body);
    if (parsed === null) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setGroups(parsed.groups);
    setTotals(parsed.totals);
    setDrafts(parsed.drafts);
    setCredited(parsed.credited);
    setOverlaps(parsed.overlaps);
    const contactByEntry = new Map<string, string | null>();
    for (const c of parsed.groups) {
      for (const p of c.projects) {
        for (const ph of p.phases) {
          for (const e of ph.entries) contactByEntry.set(e.id, c.contactId);
        }
      }
    }
    setEntryContact(contactByEntry);
    setSelected((prev) => new Set([...prev].filter((id) => contactByEntry.has(id))));
    if (!isErr(wipRes.body)) {
      const w = parseWip(wipRes.body);
      if (w !== null) {
        // D9: the WIP figure is the pile total in the head; each project row carries its oldest entry.
        setWip(w.rows);
      }
    }
    setLoading(false);
  }, [client, workspaceId, canRead, fromDate, throughDate]);

  useEffect(() => {
    void load();
  }, [load]);

  // D239 pj-bill-period: tick every open entry of one contact at once ("alles noch Offene").
  const toggleContact = useCallback((contact: PreviewContact) => {
    const ids = contact.projects.flatMap((p) => p.phases.flatMap((ph) => ph.entries.map((e) => e.id)));
    setSelected((prev) => {
      const all = ids.every((id) => prev.has(id));
      const next = new Set(prev);
      for (const id of ids) {
        if (all) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }, []);

  // D239 pj-bill-release-ui: give a draft's hours back by hand. One click, one call (busy guards a double click).
  const release = useCallback(
    async (invoiceId: string) => {
      if (workspaceId === null || busy) return;
      setWriteError(null);
      setBusy(true);
      const response = await client.call('billing_release_time', { workspaceId, invoiceId, idempotencyKey: newKey() });
      setBusy(false);
      if (isErr(response.body)) setWriteError(response.body);
      await load();
    },
    [client, workspaceId, busy, load],
  );

  // D239 pj-use-credit (billing.credit_note_time = ask): the person decides per credit note.
  const releaseCredited = useCallback(
    async (creditNoteId: string) => {
      if (workspaceId === null || busy) return;
      setWriteError(null);
      setBusy(true);
      const response = await client.call('billing_release_credited_time', { workspaceId, creditNoteId, idempotencyKey: newKey() });
      setBusy(false);
      if (isErr(response.body)) setWriteError(response.body);
      await load();
    },
    [client, workspaceId, busy, load],
  );

  const toggleProject = useCallback((ids: readonly string[]) => {
    setSelected((prev) => {
      const all = ids.every((id) => prev.has(id));
      const next = new Set(prev);
      for (const id of ids) {
        if (all) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }, []);

  const toggle = useCallback((entryId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) next.delete(entryId);
      else next.add(entryId);
      return next;
    });
  }, []);

  // One invoice, one debtor: the CTA is enabled only when every selected entry shares one contact.
  const selectionContacts = useMemo(() => {
    const set = new Set<string | null>();
    for (const id of selected) set.add(entryContact.get(id) ?? null);
    return set;
  }, [selected, entryContact]);
  const mixedSelection = selectionContacts.size > 1;
  const activeContact = selectionContacts.size === 1 ? [...selectionContacts][0] : null;

  // The selection's hours (a duration, added here); its money is the invoice's to compute, never the browser's.
  const selectedMinutes = useMemo(() => {
    let sum = 0;
    for (const c of groups) {
      for (const p of c.projects) {
        for (const ph of p.phases) {
          for (const e of ph.entries) if (selected.has(e.id)) sum += e.billedMinutes ?? e.minutes;
        }
      }
    }
    return sum;
  }, [groups, selected]);

  // What the draft will not carry, said before it is made: afterwards these hours are on no open list.
  const travelLeft = useMemo(() => {
    const of = groups
      .flatMap((c) => c.projects.flatMap((p) => p.phases.flatMap((ph) => ph.entries.map((e) => ({ id: e.id, travel: e.travel, currency: p.currency ?? c.currency ?? '' })))))
      .filter((e) => selected.has(e.id) && e.travel !== undefined);
    if (of.length === 0) return null;
    const sum = (k: 'minutes' | 'km' | 'costMinor', list = of) => list.reduce((n, e) => n + (e.travel?.[k] ?? 0), 0);
    const [minutes, km] = [sum('minutes'), sum('km')];
    // One figure per currency of the projects, never a sum across them.
    const costs = [...new Set(of.map((e) => e.currency))].map((c) => sum('costMinor', of.filter((e) => e.currency === c))).filter((x) => x > 0);
    return [
      ...(minutes > 0 ? [`${formatMinutes(minutes)} h`] : []),
      ...(km > 0 ? [`${km} km`] : []),
      // The entry names no currency for it, so none is claimed here.
      ...costs.map((cost) => t('billing.travelCost', { amount: formatMoney(cost, '').trim() })),
    ].join(', ');
  }, [groups, selected, t]);

  // Minutes of one person that would be billed twice: per chosen entry, the part that a billed entry or an earlier chosen
  // one already holds (a pair names the earlier entry first), each minute once.
  const twice = useMemo(() => {
    const held = new Map<string, { from: number; to: number }[]>();
    for (const o of overlaps) {
      if (!o.entryIds.every((id) => selected.has(id) || id === o.billedEntryId)) continue;
      const entry = (o.entryIds[1] === o.billedEntryId ? o.entryIds[0] : o.entryIds[1]) as string;
      const from = Date.parse(o.from);
      held.set(entry, [...(held.get(entry) ?? []), { from, to: from + o.minutes * 60000 }]);
    }
    let sum = 0;
    for (const spans of held.values()) {
      let end = -Infinity;
      for (const s of spans.sort((a, b) => a.from - b.from)) {
        sum += Math.max(0, s.to - Math.max(s.from, end));
        end = Math.max(end, s.to);
      }
    }
    return Math.round(sum / 60000);
  }, [overlaps, selected]);

  // The page header carries the pile's size and its totals per currency (pick A), not a total line of its own.
  useEffect(() => {
    if (onSummary === undefined) return;
    onSummary(loading || failed ? null : t('billing.summary', { count: String(entryContact.size), totals: totalsText(totals) }));
  }, [onSummary, loading, failed, entryContact, totals, t]);

  const generate = useCallback(async () => {
    if (workspaceId === null || activeContact === null || selected.size === 0) return;
    setWriteError(null);
    setBusy(true);
    const response = await client.call('billing_generate_invoice', {
      workspaceId,
      contactId: activeContact,
      timeEntryIds: [...selected],
      // U4: the grouping chosen for THIS invoice; the engine keeps the hour-once claim (D239).
      groupBy,
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(response.body)) {
      setWriteError(response.body);
      await load();
      return;
    }
    const invoiceId = (response.body as { invoiceId?: string }).invoiceId;
    setSelected(new Set());
    if (typeof invoiceId === 'string') navigate(documentHref(invoiceId));
    else await load();
  }, [client, workspaceId, activeContact, selected, groupBy, navigate, load]);

  const errorMessage = (error: Err): string => {
    const known = ['mixed_contacts', 'already_billed', 'currency_mismatch', 'invoice_not_draft', 'empty_selection', 'vat_code_missing', 'time_backed_lines', 'credit_time_stays_billed', 'ceiling_reached', 'ceiling_other_currency', 'ceiling_changed_meanwhile'];
    return refusalText(t, error, { own: 'billing.error', known, fallback: 'billing.error.transport' });
  };

  if (!canRead || denied) {
    return (
      <section className="time-billing" aria-labelledby="billing-title">
        <h2 id="billing-title" className="time-rates-title">
          {t('billing.section.title')}
        </h2>
        <PermissionDenied body={t('billing.error.permissionDenied')} />
      </section>
    );
  }

  const byProject = pageGroup === 'project';
  const periodSet = fromDate !== null || throughDate !== null;
  const contactOfSelection = activeContact === null ? null : labels.contact(activeContact);
  const minutesOf = (entries: readonly PreviewEntry[]) => entries.reduce((sum, e) => sum + (e.billedMinutes ?? e.minutes), 0);

  // UI pass 25.11.2026 (pick A, "Nicht verrechnet"): the customer row, its projects under it, a project opens its
  // entries below itself; the draft bar carries the choice per invoice. Every figure is the engine's (P1); the browser
  // adds durations only, never money.
  const projectRows = (c: PreviewContact) =>
    c.projects.map((p) => {
      const entries = p.phases.flatMap((ph) => ph.entries);
      const ids = entries.map((e) => e.id);
      return {
        p,
        entries,
        ids,
        ticked: ids.filter((id) => selected.has(id)).length,
        old: wip.find((w) => w.projectId === p.projectId),
        currency: p.currency ?? c.currency ?? 'CHF',
        open: openProject === p.projectId,
        ref: labels.projectRef(p.projectId),
      };
    });

  const table = (
    <table className="time-billing-tree">
      <thead>
        <tr>
          <th scope="col" className="time-billing-check">
            <span className="visually-hidden">{t('billing.col.select')}</span>
          </th>
          <th scope="col">{t('billing.col.number')}</th>
          <th scope="col" className="time-billing-fill">{t('billing.col.project')}</th>
          {byProject && <th scope="col">{t('billing.col.contact')}</th>}
          <th scope="col" className="time-num">
            {t('billing.col.entries')}
          </th>
          <th scope="col" className="time-num">
            {t('billing.col.hours')}
          </th>
          <th scope="col" className="time-num">
            {t('billing.col.value')}
          </th>
          <th scope="col">{t('billing.wip.oldest')}</th>
        </tr>
      </thead>
      {groups.map((c) => {
        const rows = projectRows(c);
        const ids = rows.flatMap((r) => r.ids);
        const ticked = ids.filter((id) => selected.has(id)).length;
        const contactTotals: CurrencyTotal[] = c.totals ?? [{ currency: c.currency, totalRappen: c.subtotalRappen ?? 0 }];
        const name = labels.contact(c.contactId);
        return (
          <tbody key={c.contactId ?? 'none'}>
            {!byProject && (
              <tr className="time-billing-contact">
                <td className="time-billing-check">
                  <Check
                    checked={ids.length > 0 && ticked === ids.length}
                    mixed={ticked > 0 && ticked < ids.length}
                    onChange={() => toggleContact(c)}
                    label={t('billing.col.selectContact', { contact: name })}
                  />
                </td>
                <td colSpan={6}>
                  <b>{name}</b>
                  <span className="time-billing-sub t-num">
                    {formatMinutes(rows.reduce((sum, r) => sum + minutesOf(r.entries), 0))} · {totalsText(contactTotals)}
                  </span>
                </td>
              </tr>
            )}
            {rows.map((r) => [
              <tr key={`p:${r.p.projectId}`} className={`time-billing-project${r.open ? ' time-billing-project--open' : ''}`}>
                <td className="time-billing-check">
                  <Check
                    checked={r.ids.length > 0 && r.ticked === r.ids.length}
                    mixed={r.ticked > 0 && r.ticked < r.ids.length}
                    onChange={() => toggleProject(r.ids)}
                    label={t('billing.col.selectProject', { project: `${r.ref.code} ${r.ref.name}`.trim() })}
                  />
                </td>
                <td className="time-billing-no">{r.ref.code}</td>
                <td className="time-billing-pcell time-billing-fill">
                  <button type="button" className="time-billing-open" aria-expanded={r.open} title={r.ref.name} onClick={() => setOpenProject(r.open ? null : r.p.projectId)}>
                    {r.ref.name}
                  </button>
                </td>
                {byProject && <td className="time-billing-dim">{name}</td>}
                <td className="time-num">{r.entries.length}</td>
                <td className="time-num">{formatMinutes(minutesOf(r.entries))}</td>
                <td className="time-num" data-money="">
                  {formatMoney(r.p.subtotalRappen, r.currency)}
                </td>
                <td className="time-billing-dim">
                  {r.old?.oldestEntryDate != null ? `${formatDate(r.old.oldestEntryDate)} (${r.old.oldestEntryAgeDays ?? 0} ${t('billing.wip.days')})` : ''}
                </td>
              </tr>,
              ...(r.open
                ? r.entries.map((e) => (
                    <tr key={e.id} className="time-billing-entry">
                      <td className="time-billing-check">
                        <Check checked={selected.has(e.id)} onChange={() => toggle(e.id)} label={t('billing.col.selectEntry', { project: `${r.ref.code} ${r.ref.name}`.trim() })} />
                      </td>
                      <td className="time-billing-dim">{formatDate(bookDayOf(e.startedAt))}</td>
                      <td colSpan={byProject ? 3 : 2} className="time-billing-note time-billing-fill" title={e.notes ?? undefined}>
                        {e.notes ?? ''}
                      </td>
                      <td className="time-num" title={e.billedMinutes !== undefined && e.billedMinutes !== e.minutes ? t('billing.worked', { hours: formatMinutes(e.minutes) }) : undefined}>
                        {formatMinutes(e.billedMinutes ?? e.minutes)}
                      </td>
                      <td className="time-num" data-money="">
                        {formatMoney(e.valueRappen, r.currency)}
                      </td>
                      <td />
                    </tr>
                  ))
                : []),
            ])}
          </tbody>
        );
      })}
    </table>
  );

  // The phone: two lines per project, the name and its value, then "Nr · Kunde · Stunden" (STOP 3 class d).
  const phoneRows = (
    <ul className="pz-rows time-billing-rows" aria-label={t('billing.section.title')}>
      {groups.flatMap((c) =>
        projectRows(c).map((r) => (
          <li key={r.p.projectId} className="pz-row time-billing-row">
            <Check
              checked={r.ids.length > 0 && r.ticked === r.ids.length}
              mixed={r.ticked > 0 && r.ticked < r.ids.length}
              onChange={() => toggleProject(r.ids)}
              label={t('billing.col.selectProject', { project: `${r.ref.code} ${r.ref.name}`.trim() })}
            />
            <span className="pz-row__button time-billing-rowtext">
              <span className="pz-row__title">{r.ref.name}</span>
              <span className="pz-row__figure t-money">{formatMoney(r.p.subtotalRappen, r.currency)}</span>
              <span className="pz-row__meta">{[r.ref.code, labels.contact(c.contactId), formatMinutes(minutesOf(r.entries))].filter((x) => x !== '').join(' · ')}</span>
            </span>
          </li>
        )),
      )}
    </ul>
  );

  const draftBar = (
    <div className="time-billing-dbar u-fill-bar" role="group" aria-label={t('billing.dbar.label')}>
      <span className="time-billing-dbar-sum t-num">{t('billing.dbar.selected', { count: String(selected.size), hours: formatMinutes(selectedMinutes) })}</span>
      {/* Class j: the customer is the bar's one fill slot (ellipsis, full name on hover); the act stays at the end. */}
      <span className="u-fill time-billing-dim" title={!mixedSelection && contactOfSelection !== null ? contactOfSelection : undefined}>
        {mixedSelection ? <Status kind="warn" label={t('billing.error.mixed_contacts')} /> : contactOfSelection}
      </span>
      {phone ? (
        // The phone keeps the bar to two rows: Positionen pro is a choice in one menu beside the period.
        <OverflowMenu
          className="time-billing-dbar-menu"
          label={t('billing.groupBy.label')}
          items={GROUP_BY.map((g) => ({
            key: g,
            label: t(`billing.groupBy.${g}`),
            group: t('billing.groupBy.label'),
            checked: groupBy === g,
            onSelect: () => setGroupBy(g),
          }))}
        />
      ) : (
        <>
          <span className="time-billing-dbar-label">{t('billing.groupBy.label')}</span>
          <Select
            value={groupBy}
            onChange={(v) => setGroupBy(v)}
            options={GROUP_BY.map((g) => ({ value: g, label: t(`billing.groupBy.${g}`) }))}
            ariaLabel={t('billing.groupBy.label')}
          />
        </>
      )}
      <span className="time-billing-period" role="group" aria-label={t('billing.period.label')}>
        <span title={t('billing.period.from')}>
          <DateField value={fromDate} onChange={setFromDate} ariaLabel={t('billing.period.from')} max={throughDate} />
        </span>
        <span title={t('billing.period.through')}>
          <DateField
            value={throughDate}
            onChange={setThroughDate}
            ariaLabel={t('billing.period.through')}
            min={fromDate}
            invalid={fromDate !== null && throughDate !== null && fromDate > throughDate}
          />
        </span>
      </span>
      {canGenerate && (
        // The one act of the tab that issues a document: it alone wears the brass.
        <button
          type="button"
          className="btn btn--primary btn--sm time-billing-dbar-act"
          aria-label={phone ? t('billing.action.generate_draft') : undefined}
          disabled={selected.size === 0 || mixedSelection || busy}
          title={selected.size === 0 ? t('billing.dbar.pick') : mixedSelection ? t('billing.error.mixed_contacts') : undefined}
          onClick={() => void generate()}
        >
          {/* The phone says the act in two words so the counts keep their hours on the same row; the name stays whole. */}
          {phone ? t('billing.action.generate_draft_short') : t('billing.action.generate_draft')}
        </button>
      )}
    </div>
  );

  return (
    <section className="time-billing" aria-label={t('billing.section.title')}>
      {!embedded && (
        <h2 id="billing-title" className="time-rates-title">
          {t('billing.section.title')}
        </h2>
      )}

      <Tabs
        label={t('billing.held.label')}
        activeId={held}
        onChange={(v) => setHeld(v === 'draft' ? 'draft' : v === 'cred' ? 'cred' : 'open')}
        tabs={[
          { id: 'open', label: `${t('billing.held.open')} ${entryContact.size}` },
          { id: 'draft', label: `${t('billing.held.draft')} ${drafts.length}` },
          { id: 'cred', label: `${t('billing.held.cred')} ${credited.length}` },
        ]}
      >
        {writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}
        {failed && <ErrorBanner context="read" message={t('billing.error.transport')} onRetry={() => void load()} />}

        {held === 'open' &&
          (loading ? (
            <div role="status" aria-busy="true" aria-live="polite">
              <span className="visually-hidden">{t('billing.loading')}</span>
              <Skeleton rows={3} height={36} />
            </div>
          ) : groups.length === 0 ? (
            periodSet ? (
              <EmptyState
                title={t('billing.empty.unbilled')}
                filtered={{
                  onClear: () => {
                    setFromDate(null);
                    setThroughDate(null);
                  },
                  clearLabel: t('billing.period.clear'),
                }}
              />
            ) : (
              <EmptyState title={t('billing.empty.unbilled')} {...(can(CAP.timeRead) ? { action: { label: t('billing.empty.toTime'), to: '/time' } } : {})} />
            )
          ) : (
            <>
              {phone ? phoneRows : table}
              {draftBar}
              {travelLeft !== null && <Status kind="warn" label={t('billing.travelNotBilled', { travel: travelLeft })} />}
              {twice > 0 && <Status kind="warn" label={t('billing.minutesTwice', { hours: formatMinutes(twice) })} />}
            </>
          ))}

        {held === 'draft' && (
          <HeldList
            rows={drafts.map((d) => ({ key: d.invoiceId, contact: labels.contact(d.contactId), count: d.entryCount, value: formatMoney(d.valueRappen, d.currency) }))}
            empty={t('billing.drafts.empty')}
            openLabel={t('billing.drafts.open')}
            releaseLabel={t('billing.drafts.release')}
            canRelease={canGenerate}
            busy={busy}
            onOpen={(id) => navigate(documentHref(id))}
            onRelease={(id) => void release(id)}
            onBack={() => setHeld('open')}
            backLabel={t('billing.held.open')}
          />
        )}

        {held === 'cred' && (
          <HeldList
            rows={credited.map((c) => ({ key: c.creditNoteId, contact: labels.contact(c.contactId), count: c.entryCount, value: '' }))}
            empty={t('billing.credited.empty')}
            openLabel={t('billing.credited.open')}
            releaseLabel={t('billing.credited.release')}
            canRelease={canGenerate}
            busy={busy}
            onOpen={(id) => navigate(documentHref(id))}
            onRelease={(id) => void releaseCredited(id)}
            onBack={() => setHeld('open')}
            backLabel={t('billing.held.open')}
          />
        )}
      </Tabs>
    </section>
  );
}

/** A checkbox in its 32px check cell (K-14); `mixed` marks a customer or project partly ticked. */
function Check({ checked, mixed = false, onChange, label }: { checked: boolean; mixed?: boolean; onChange: () => void; label: string }) {
  return (
    <label className="check-cell">
      <input
        type="checkbox"
        checked={checked}
        ref={(el) => {
          if (el !== null) el.indeterminate = mixed && !checked;
        }}
        onChange={onChange}
        aria-label={label}
      />
    </label>
  );
}

/** The hours held on a draft or given back by a credit note: one row each, open and release as icons. */
function HeldList({
  rows,
  empty,
  openLabel,
  releaseLabel,
  canRelease,
  busy,
  onOpen,
  onRelease,
  onBack,
  backLabel,
}: {
  rows: { key: string; contact: string; count: number; value: string }[];
  empty: string;
  openLabel: string;
  releaseLabel: string;
  canRelease: boolean;
  busy: boolean;
  onOpen: (id: string) => void;
  onRelease: (id: string) => void;
  onBack: () => void;
  backLabel: string;
}) {
  const t = useT();
  if (rows.length === 0) return <EmptyState title={empty} action={{ label: backLabel, onClick: onBack }} />;
  return (
    <ul className="time-billing-draft-list">
      {rows.map((r) => (
        <li key={r.key} className="time-billing-draft">
          <span>{r.contact}</span>
          <span className="time-num">{t('billing.drafts.entries', { count: r.count })}</span>
          <span className="time-num t-money">{r.value}</span>
          <IconButton icon="open" small name={openLabel} context={r.contact} onClick={() => onOpen(r.key)} />
          {canRelease && <IconButton icon="restore" small name={releaseLabel} context={r.contact} disabled={busy} onClick={() => onRelease(r.key)} />}
        </li>
      ))}
    </ul>
  );
}

export default Unbilled;
