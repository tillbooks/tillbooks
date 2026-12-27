/**
 * The Tarife (rate cards, B01 T20), moved off the Zeit page to Einstellungen › Verkauf beside the Zeit settings (UI pass
 * 25.11.2026, the owner's pick A for Projekte und Zeit: "die Tarife ziehen in die Einstellungen"). Settings get their
 * own screen, never a panel stacked under the content they configure. The capability is the same as it was on `/time`:
 * the register (Standard, Mitarbeiter, Projekt, Kunde, Tätigkeit by name; Satz, Kosten, Währung, Einheit, gültig ab),
 * a new card, and ending a card (`rate_card_list`, `rate_card_upsert`, `rate_card_end`, `rate_card_overlap` refused).
 *
 * The form follows `manage_master_data`; the register stays readable for whoever may read it. Every write runs once
 * per click (`writeOnce.ts`).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate } from '../../i18n';
import { ErrorBanner, Skeleton, refusalText } from '../../components/states';
import { DataTable } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { SignedAmount } from '../../components/SignedAmount';
import { Select } from '../../components/Select';
import { DateField } from '../../components/DateField';
import { useSeatLabel } from './seatLabels';
import { RATE_CARD_SCOPES, parseRateCards, type RateCard } from './model';
import type { Ref } from './EntryForm';
import { useTimeSettings } from './timeSettings';
import { useWriteOnce } from './writeOnce';
import './Time.css';

interface RateDraft {
  scope: string;
  scopeRef: string;
  rate: string;
  cost: string;
  currency: string;
  unit: 'hour' | 'day';
  validFrom: string;
}

const EMPTY_RATE: RateDraft = { scope: 'default', scopeRef: '', rate: '', cost: '', currency: 'CHF', unit: 'hour', validFrom: '' };

function refsOf(body: unknown, key: string, keep: (row: Record<string, unknown>) => boolean = () => true): Ref[] {
  const raw = (body as Record<string, unknown> | null)?.[key];
  if (!Array.isArray(raw)) return [];
  return (raw as Record<string, unknown>[])
    .filter((r) => typeof r.id === 'string' && keep(r))
    .map((r) => ({ id: r.id as string, label: (key === 'projects' ? [r.code, r.name] : [r.name]).filter((x) => typeof x === 'string' && x !== '').join(' ') || (r.id as string) }));
}

export function RateCards() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const seatLabel = useSeatLabel();
  const { settings } = useTimeSettings(workspaceId);
  const { once, saving } = useWriteOnce();
  const canRates = can(CAP.manageMasterData);

  const [cards, setCards] = useState<RateCard[]>([]);
  const [projects, setProjects] = useState<Ref[]>([]);
  const [contacts, setContacts] = useState<Ref[]>([]);
  const [activities, setActivities] = useState<Ref[]>([]);
  const [members, setMembers] = useState<Ref[]>([]);
  const [loading, setLoading] = useState(true);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [rateDraft, setRateDraft] = useState<RateDraft>(EMPTY_RATE);
  const [endingCardId, setEndingCardId] = useState<string | null>(null);
  const [endDate, setEndDate] = useState('');

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    const [rateCards, projectList, items, contactList, memberList] = await Promise.all([
      client.call('rate_card_list', { workspaceId }),
      client.call('project_list', { workspaceId }),
      client.call('list_items', { workspaceId }),
      client.call('list_contacts', { workspaceId }),
      client.call('list_members', { workspaceId }),
    ]);
    if (!isErr(rateCards.body)) setCards(parseRateCards(rateCards.body));
    if (!isErr(projectList.body)) setProjects(refsOf(projectList.body, 'projects'));
    // pj-task-activity (e1): an activity is a service item; a product is never one.
    if (!isErr(items.body)) setActivities(refsOf(items.body, 'items', (r) => r.kind !== 'product' && r.status !== 'archived'));
    if (!isErr(contactList.body)) setContacts(refsOf(contactList.body, 'contacts'));
    if (!isErr(memberList.body)) {
      const raw = (memberList.body as unknown as { members?: { userId?: string | null; actorId?: string | null }[] }).members ?? [];
      setMembers(
        raw
          .map((m) => m.userId ?? m.actorId ?? '')
          .filter((id) => id !== '')
          .map((id) => ({ id, label: id })),
      );
    }
    setLoading(false);
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const write = useCallback(
    async (slot: string, action: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
      if (workspaceId === null) return null;
      setWriteError(null);
      return once(slot, async (idempotencyKey) => {
        const response = await client.call(action, { workspaceId, ...input, idempotencyKey });
        if (isErr(response.body)) {
          setWriteError(response.body);
          return { landed: false, value: null };
        }
        await load();
        return { landed: true, value: response.body as unknown as Record<string, unknown> };
      });
    },
    [client, workspaceId, load, once],
  );

  const personLabel = useCallback((id: string) => seatLabel(id).label, [seatLabel]);
  const projectLabel = useMemo(() => {
    const byId = new Map(projects.map((p) => [p.id, p.label]));
    return (id: string) => byId.get(id) ?? id;
  }, [projects]);

  const upsertRate = useCallback(async () => {
    const rate = Math.round(Number(rateDraft.rate.replace(',', '.')) * 100);
    const cost = rateDraft.cost === '' ? null : Math.round(Number(rateDraft.cost.replace(',', '.')) * 100);
    const body = await write('rate', 'rate_card_upsert', {
      scope: rateDraft.scope,
      ...(rateDraft.scope === 'default' || rateDraft.scopeRef === '' ? {} : { scopeRef: rateDraft.scopeRef }),
      rateMinor: Number.isFinite(rate) ? rate : rateDraft.rate,
      ...(cost === null || !Number.isFinite(cost) ? {} : { costRateMinor: cost }),
      ...(rateDraft.currency === 'CHF' ? {} : { currency: rateDraft.currency }),
      ...(rateDraft.unit === 'day' ? { unit: 'day' } : {}),
      validFrom: rateDraft.validFrom,
    });
    if (body !== null) setRateDraft(EMPTY_RATE);
  }, [write, rateDraft]);

  const errorMessage = (error: Err): string =>
    refusalText(t, error, {
      own: 'time.error',
      known: ['rate_card_overlap', 'invalid_rate_card', 'rate_card_already_ended', 'project_not_found', 'contact_not_found', 'item_not_found'],
      keys: { permission_denied: 'time.error.permissionDenied.write' },
    });

  const refLabel = useCallback(
    (card: RateCard): string => {
      const ref = card.scopeRef ?? '';
      if (card.scope === 'project') return projectLabel(ref);
      if (card.scope === 'client') return contacts.find((c) => c.id === ref)?.label ?? ref;
      if (card.scope === 'activity') return activities.find((a) => a.id === ref)?.label ?? ref;
      if (card.scope === 'employee') return personLabel(ref);
      return '–';
    },
    [projectLabel, contacts, activities, personLabel],
  );
  const refOptions = (scope: string) => {
    const list = scope === 'project' ? projects : scope === 'client' ? contacts : scope === 'activity' ? activities : members.map((m) => ({ id: m.id, label: personLabel(m.id) }));
    return [{ value: '', label: t('time.rates.pick') }, ...list.map((r) => ({ value: r.id, label: r.label }))];
  };

  // D311: the shared list. The register answers every card.
  const rateColumns = useMemo<TableColumn<RateCard>[]>(
    () => [
      { key: 'scope', header: t('time.rates.col.scope'), kind: 'category', value: (card) => t(`time.rates.scope.${card.scope}`) },
      { key: 'ref', name: true, header: t('time.rates.col.ref'), value: refLabel },
      {
        key: 'rate',
        header: t('time.rates.col.rate'),
        kind: 'amount',
        value: (card) => ({ minor: card.rateMinor, currency: card.currency }),
        render: (card) => (
          <>
            <SignedAmount minor={card.rateMinor} currency={card.currency} plus={false} spaced />
            {card.unit === 'day' && <span className="time-notes"> / {t('time.rates.unit.day')}</span>}
          </>
        ),
      },
      {
        key: 'cost',
        header: t('time.rates.col.cost'),
        kind: 'amount',
        value: (card) => (card.costRateMinor === null ? null : { minor: card.costRateMinor, currency: card.currency }),
        render: (card) => (card.costRateMinor === null ? '–' : <SignedAmount minor={card.costRateMinor} currency={card.currency} plus={false} spaced />),
      },
      {
        key: 'validity',
        header: t('time.rates.col.validity'),
        kind: 'date',
        // By the day a card starts.
        value: (card) => card.validFrom,
        render: (card) => (
          <>
            {formatDate(card.validFrom)}
            {card.validTo !== null && ` – ${formatDate(card.validTo)}`}
          </>
        ),
      },
      {
        key: 'actions',
        header: t('time.col.actions'),
        control: true,
        align: 'end',
        render: (card) => (
          <span className="time-actions">
            {canRates && card.validTo === null && (
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => {
                  setEndingCardId(endingCardId === card.id ? null : card.id);
                  setEndDate('');
                }}
              >
                {t('time.rates.action.end')}
              </button>
            )}
            {endingCardId === card.id && (
              <form
                className="time-editor"
                aria-label={t('time.rates.action.end')}
                onSubmit={(e) => {
                  e.preventDefault();
                  if (endDate === '') return;
                  void write(`end:${card.id}`, 'rate_card_end', { rateCardId: card.id, validTo: endDate }).then((body) => {
                    if (body !== null) setEndingCardId(null);
                  });
                }}
              >
                <label className="time-field">
                  <span>{t('time.rates.field.validTo')}</span>
                  <DateField value={endDate === '' ? null : endDate} onChange={(iso) => setEndDate(iso ?? '')} ariaLabel={t('time.rates.field.validTo')} />
                </label>
                <button type="submit" className="btn btn--secondary btn--sm" disabled={saving}>
                  {t('time.rates.action.end')}
                </button>
              </form>
            )}
          </span>
        ),
      },
    ],
    [t, refLabel, canRates, endingCardId, endDate, saving, write],
  );
  const list = useTableList<RateCard>({ id: 'time.rates', columns: rateColumns, rows: cards, rowKey: (card) => card.id, loads: 'all' });

  if (workspaceId === null) return null;

  return (
    <section id="time-rates" className="time-rates" aria-labelledby="time-rates-title">
      <h2 id="time-rates-title" className="time-rates-title">
        {t('time.rates.title')}
      </h2>
      {writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}
      {loading ? (
        <Skeleton rows={2} height={36} />
      ) : cards.length === 0 ? (
        <p className="time-rates-empty">{t('time.rates.empty')}</p>
      ) : (
        <DataTable list={list} caption={t('time.rates.tableCaption')} />
      )}

      {canRates && (
        <form
          className="time-editor time-rates-form"
          aria-label={cards.length === 0 ? t('time.rates.addDefault') : t('time.rates.add')}
          onSubmit={(e) => {
            e.preventDefault();
            if (rateDraft.validFrom === '') return;
            void upsertRate();
          }}
        >
          <label className="time-field">
            <span>{t('time.rates.col.scope')}</span>
            <Select
              value={rateDraft.scope}
              onChange={(val) => setRateDraft({ ...rateDraft, scope: val, scopeRef: '' })}
              options={RATE_CARD_SCOPES.map((scope) => ({ value: scope, label: t(`time.rates.scope.${scope}`) }))}
              ariaLabel={t('time.rates.col.scope')}
            />
          </label>
          {rateDraft.scope !== 'default' && (
            // pj-rate-ref: the client, the person, the project or the activity by NAME, never a typed id.
            <label className="time-field">
              <span>{t('time.rates.col.ref')}</span>
              <Select
                value={rateDraft.scopeRef}
                onChange={(val) => setRateDraft({ ...rateDraft, scopeRef: val })}
                options={refOptions(rateDraft.scope)}
                ariaLabel={t('time.rates.col.ref')}
              />
            </label>
          )}
          {settings.dayRates && (
            <label className="time-field">
              <span>{t('time.rates.field.unit')}</span>
              <Select
                value={rateDraft.unit}
                onChange={(val) => setRateDraft({ ...rateDraft, unit: val === 'day' ? 'day' : 'hour' })}
                options={[
                  { value: 'hour', label: t('time.rates.unit.hour') },
                  { value: 'day', label: t('time.rates.unit.day') },
                ]}
                ariaLabel={t('time.rates.field.unit')}
              />
            </label>
          )}
          <label className="time-field">
            <span>{rateDraft.unit === 'day' ? t('time.rates.field.dayRate') : t('time.rates.field.rate')}</span>
            <input className="field t-money" type="text" inputMode="decimal" value={rateDraft.rate} onChange={(e) => setRateDraft({ ...rateDraft, rate: e.target.value })} required />
          </label>
          <label className="time-field">
            <span>{t('time.rates.field.cost')}</span>
            <input className="field t-money" type="text" inputMode="decimal" value={rateDraft.cost} onChange={(e) => setRateDraft({ ...rateDraft, cost: e.target.value })} />
          </label>
          <label className="time-field">
            <span>{t('time.rates.field.currency')}</span>
            <Select
              value={rateDraft.currency}
              onChange={(val) => setRateDraft({ ...rateDraft, currency: val })}
              options={['CHF', 'EUR', 'USD', 'GBP'].map((c) => ({ value: c, label: c }))}
              ariaLabel={t('time.rates.field.currency')}
            />
          </label>
          <label className="time-field">
            <span>{t('time.rates.field.validFrom')}</span>
            <DateField value={rateDraft.validFrom === '' ? null : rateDraft.validFrom} onChange={(iso) => setRateDraft({ ...rateDraft, validFrom: iso ?? '' })} ariaLabel={t('time.rates.field.validFrom')} />
          </label>
          <button type="submit" className="btn btn--secondary btn--sm" disabled={saving}>
            {cards.length === 0 ? t('time.rates.addDefault') : t('time.rates.add')}
          </button>
        </form>
      )}
    </section>
  );
}

export default RateCards;
