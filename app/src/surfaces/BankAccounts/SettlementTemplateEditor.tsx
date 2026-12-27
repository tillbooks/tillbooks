/**
 * A43 §3, the booking template of ONE settlement source in the Studio: the clearing account, and per event
 * kind what the import does (book on an account with a tax code, skip, ask a person). It calls
 * `set_settlement_template`, which no other Studio surface does, so a person using only the Studio can
 * connect a source.
 *
 * THE ENGINE DECIDES. The editor sends the whole template; the engine checks every account and code against
 * the books as they are now and refuses naming the field (`invalid_account`, `account_archived`,
 * `unknown_tax_code`, `archived_tax_code`, `tax_code_unsupported`). A kind left unmapped stays unmapped, and
 * the import refuses a file that carries it: the editor never invents a booking.
 *
 * TWO WAYS TO SAVE. As a form (a new source, a table being read) it has its button: nothing is stored before the whole
 * template is said. Under a settings row (`live`) every pick is stored at once like every other setting (D315). What
 * stands on the screen is always what the engine holds plus the picks it does not hold yet: a kind set to «Buchen»
 * without its account waits, a refused pick stays with «Nicht gespeichert» and goes again with the next one (two stale
 * accounts can only be repaired together). Each write reads the template first and changes only what was picked, so a
 * change by somebody else survives, and so does the Rückgängig the caller gets.
 *
 * A CHANGED CLEARING ACCOUNT that was in use needs the day it counts from (A42 §18): the engine answers so, the account stays a
 * pick, and `ClearingDays` asks for the day. The other picks are stored meanwhile.
 *
 * Low cognitive load (DESIGN.md rule 7): one row per kind, three shared Selects, no helper sentences; the
 * five states: the skeleton while it loads, the error, the padlock without `post`, the form, and saved.
 */
import { useCallback, useEffect, useId, useReducer, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useT } from '../../i18n';
import { Select, type SelectOption } from '../../components/Select';
import { ErrorBanner, PermissionDenied, Skeleton, refusalText } from '../../components/states';
import { ASKS_FOR_A_DAY, CLEARING_REFUSALS, ClearingDays, type DaysTaken } from './ClearingDays';
import './SettlementTemplateEditor.css';

/** Every event kind of till-settlement/v1, in the format's own order. */
export const SETTLEMENT_KINDS = [
  'sale',
  'refund',
  'processing_fee',
  'service_fee',
  'third_party_payout',
  'third_party_payout_reversal',
  'reserve',
  'bank_payout',
  'bank_payout_summary',
  'other',
] as const;
export type SettlementKind = (typeof SETTLEMENT_KINDS)[number];

type Action = 'book' | 'skip' | 'attention' | 'unmapped';

interface KindDraft {
  action: Action;
  accountId: string;
  taxCode: string;
}

interface Draft {
  clearingAccountId: string;
  kinds: Record<SettlementKind, KindDraft>;
}

export interface AccountDto {
  id: string;
  number: string;
  name: string;
  type?: string;
  archived?: boolean;
}

interface TaxCodeDto {
  code: string;
  kind: string;
  label: string;
  active: boolean;
}

/** The template as `get_settlement_template` describes it. */
export interface TemplateDto {
  clearingAccountId: string;
  kinds: Record<string, { action: Action; accountId?: string; taxCode?: string | null }>;
}

/** The kinds a fresh template starts with, as the engine defaults them. */
const DEFAULTS: Partial<Record<SettlementKind, Action>> = { bank_payout: 'skip', bank_payout_summary: 'skip', reserve: 'skip', other: 'attention' };

/** The tax-code kinds the engine books a settlement event under. */
const BOOKABLE_TAX_KINDS = new Set(['output', 'input', 'zero', 'exempt']);

/** The refusals the editor words itself (`settlementTemplate.refusal.<code>`). */
// D203 (critic r1 L3): `payout_not_turnover`, a payout booked to a revenue account.
export const TEMPLATE_REFUSALS = ['invalid_account', 'account_archived', 'unknown_tax_code', 'archived_tax_code', 'tax_code_unsupported', 'payout_not_turnover', 'invalid_input', ...CLEARING_REFUSALS] as const;

/** The days of the clearing accounts as the engine holds them; null while nobody has told them. */
type Days = DaysTaken['clearingDays'] | null;
interface StoredDto {
  template: TemplateDto;
  clearingDays?: { accountId: string; from: string | null }[];
  clearingConfirmed?: boolean;
}
const daysOf = (s: StoredDto | undefined): Days => (s?.clearingConfirmed === true ? (s.clearingDays ?? []).map((r) => ({ accountId: r.accountId, ...(r.from === null ? {} : { from: r.from }) })) : null);

const NO_CODE = '-';

export function draftOf(template: TemplateDto | null): Draft {
  const kinds = {} as Record<SettlementKind, KindDraft>;
  for (const k of SETTLEMENT_KINDS) {
    const rule = template?.kinds[k];
    kinds[k] = rule === undefined || template === null
      ? { action: DEFAULTS[k] ?? 'unmapped', accountId: '', taxCode: NO_CODE }
      : { action: rule.action, accountId: rule.accountId ?? '', taxCode: rule.taxCode ?? NO_CODE };
  }
  return { clearingAccountId: template?.clearingAccountId ?? '', kinds };
}

const bookable = (d: KindDraft): boolean => d.action !== 'book' || d.accountId !== '';

/** The picks of a person: only what they changed. */
interface Picks {
  clearingAccountId?: string;
  kinds: Partial<Record<SettlementKind, KindDraft>>;
}

const NO_PICKS: Picks = { kinds: {} };
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function overlay(base: Draft, picks: Picks): Draft {
  return { clearingAccountId: picks.clearingAccountId ?? base.clearingAccountId, kinds: { ...base.kinds, ...picks.kinds } };
}

/** The picks of `picks` that `keep` says yes to. */
function filterPicks(picks: Picks, keepClearing: boolean, keep: (k: SettlementKind, d: KindDraft) => boolean): Picks {
  const kinds: Picks['kinds'] = {};
  for (const k of SETTLEMENT_KINDS) {
    const d = picks.kinds[k];
    if (d !== undefined && keep(k, d)) kinds[k] = d;
  }
  return { ...(keepClearing && picks.clearingAccountId !== undefined ? { clearingAccountId: picks.clearingAccountId } : {}), kinds };
}

/** What `picks` changes in `base`, as the picks that put it back. */
function wayBack(base: Draft, picks: Picks): Picks {
  const kinds: Picks['kinds'] = {};
  for (const k of SETTLEMENT_KINDS) if (picks.kinds[k] !== undefined) kinds[k] = base.kinds[k];
  return { ...(picks.clearingAccountId === undefined ? {} : { clearingAccountId: base.clearingAccountId }), kinds };
}

/** The kinds as `set_settlement_template` takes them; an unset kind is left out. */
function kindsOf(draft: Draft): Record<string, unknown> {
  const kinds: Record<string, unknown> = {};
  for (const k of SETTLEMENT_KINDS) {
    const d = draft.kinds[k];
    if (d.action === 'unmapped') continue;
    kinds[k] = d.action === 'book' ? { action: 'book', accountId: d.accountId, taxCode: d.taxCode === NO_CODE ? null : d.taxCode } : { action: d.action };
  }
  return kinds;
}

export function SettlementTemplateEditor({
  workspaceId,
  system,
  processor,
  canPost,
  onSaved,
  onCancel,
  live = false,
  onStored,
  onMoved,
  saidBeside,
  version = 0,
}: {
  workspaceId: string;
  system: string;
  processor: string;
  canPost: boolean;
  onSaved?: () => void;
  onCancel?: () => void;
  /** Store every pick at once, without a title and a button (the editor under a settings row). */
  live?: boolean;
  /** After a live pick was stored, with its way back (null: there was no template before, or this was the way back). The
   *  way back works after the editor is closed; it answers the refusal, if there is one. */
  onStored?: (undo: (() => Promise<Err | null>) | null) => void;
  /** The rest on the old account was booked over, or that was taken back. */
  onMoved?: () => void;
  /** The line the page shows for its other acts. */
  saidBeside?: unknown;
  /** Read the stored template again when this changes: another editor of the same source may have written it. */
  version?: number;
}) {
  const t = useT();
  const client = useClient();
  const id = useId();
  // The screen is `stored` with `picks` over it. Refs, because a write that ends late reads them as they are then.
  const stored = useRef<Draft | null>(null);
  const picks = useRef<Picks>(NO_PICKS);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const [accounts, setAccounts] = useState<AccountDto[]>([]);
  const [codes, setCodes] = useState<TaxCodeDto[]>([]);
  const [loadError, setLoadError] = useState<Err | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  // The picked clearing account waits for its day; the days somebody took go with the next write.
  const [waiting, setWaiting] = useState(false);
  const held = useRef(false);
  const days = useRef<DaysTaken | null>(null);
  const [asked, setAsked] = useState(0);
  // Live: one write after the other, so a quick second pick never overtakes the first.
  const chain = useRef<Promise<unknown>>(Promise.resolve());

  const readTemplate = useCallback(async (): Promise<Err | { draft: Draft; existed: boolean; days: Days }> => {
    const { body } = await client.call('get_settlement_template', { workspaceId, system, processor });
    if (isErr(body)) return body;
    const templates = (body as unknown as { templates?: StoredDto[] }).templates ?? [];
    return { draft: draftOf(templates[0]?.template ?? null), existed: templates.length > 0, days: daysOf(templates[0]) };
  }, [client, workspaceId, system, processor]);

  const load = useCallback(async () => {
    setLoadError(null);
    const [tpl, acc, vat] = await Promise.all([
      readTemplate(),
      client.call('list_accounts', { workspaceId }),
      client.call('vat_codes', { workspaceId }),
    ]);
    const failed = [tpl, acc.body, vat.body].find((b) => 'ok' in b && isErr(b));
    if (failed !== undefined) {
      setLoadError(failed as Err);
      return;
    }
    setAccounts(((acc.body as unknown as { accounts?: AccountDto[] }).accounts ?? []).filter((a) => a.archived !== true));
    setCodes(((vat.body as unknown as { taxCodes?: TaxCodeDto[] }).taxCodes ?? []).filter((c) => c.active && BOOKABLE_TAX_KINDS.has(c.kind)));
    stored.current = (tpl as { draft: Draft }).draft;
    picks.current = NO_PICKS;
    redraw();
  }, [client, workspaceId, readTemplate]);

  useEffect(() => {
    if (canPost) void load();
  }, [load, canPost]);

  useEffect(() => {
    if (version === 0) return;
    chain.current = chain.current.then(async () => {
      const now = await readTemplate();
      if ('ok' in now || stored.current === null) return;
      stored.current = now.draft;
      setAsked((n) => n + 1);
      redraw();
    });
  }, [version, readTemplate]);

  if (!canPost) return <PermissionDenied title={t('settlementTemplate.title')} body={t('settlementTemplate.denied')} />;
  if (loadError !== null) return <ErrorBanner message={refusalText(t, loadError, { own: 'settlementTemplate.refusal', known: TEMPLATE_REFUSALS })} onRetry={() => void load()} context="read" />;
  if (stored.current === null) return <Skeleton rows={4} />;
  const draft = overlay(stored.current, picks.current);

  const accountOptions = (types: readonly string[] | null): SelectOption[] =>
    accounts.filter((a) => types === null || types.includes(a.type ?? '')).map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }));
  const balanceAccounts = accountOptions(['asset', 'liability']);
  const contraAccounts = accountOptions(null).filter((o) => o.value !== draft.clearingAccountId);
  const codeOptions: SelectOption[] = [{ value: NO_CODE, label: t('settlementTemplate.noVat') }, ...codes.map((c) => ({ value: c.code, label: `${c.code} ${c.label}` }))];
  // A kind the engine gives a rule of its own is never unset, so «Nicht gesetzt» is no choice there.
  const actionOptions = (k: SettlementKind): SelectOption[] =>
    (['book', 'skip', 'attention', 'unmapped'] as const)
      .filter((a) => a !== 'unmapped' || DEFAULTS[k] === undefined || draft.kinds[k].action === 'unmapped')
      .map((a) => ({ value: a, label: t(`settlementTemplate.action.${a}`) }));

  const send = async (next: Draft, more: DaysTaken | null) =>
    (
      await client.call('set_settlement_template', {
        workspaceId,
        system,
        processor,
        clearingAccountId: next.clearingAccountId,
        kinds: kindsOf(next),
        ...(more ?? {}),
        idempotencyKey: `a43-template-${crypto.randomUUID()}`,
      })
    ).body;

  /** Put `change` over the template as the engine holds it NOW, and store that. */
  const apply = async (change: Picks, more: DaysTaken | null = null): Promise<Err | { before: Draft; after: Draft; existed: boolean; days: Days } | null> => {
    const now = await readTemplate();
    if ('ok' in now) return now;
    const target = overlay(now.draft, change);
    if (target.clearingAccountId === '') return null;
    if (more === null && now.existed && same(target, now.draft)) return { before: now.draft, after: now.draft, existed: true, days: now.days };
    const body = await send(target, more);
    if (isErr(body)) return body;
    const said = (body as unknown as { template?: TemplateDto }).template;
    return { before: now.draft, after: said === undefined ? target : draftOf(said), existed: now.existed, days: now.days };
  };

  const hold = (yes: boolean): void => {
    held.current = yes;
    setWaiting(yes);
  };

  /** Live: store every pick that is complete. A refused one stays a pick, and the next call sends it again. */
  const flush = (): void => {
    chain.current = chain.current.then(async () => {
      const more = days.current;
      const sent = filterPicks(picks.current, more !== null || !held.current, (_k, d) => bookable(d));
      if (more === null && same(sent, NO_PICKS)) return;
      const done = await apply(sent, more);
      if (done === null) return;
      if ('ok' in done) {
        if (more === null && ASKS_FOR_A_DAY.includes(done.error)) {
          hold(true);
          setError(null);
          // The kinds picked beside it need no day.
          if (Object.keys(sent.kinds).length > 0) flush();
          return;
        }
        days.current = null;
        setError(done);
        return;
      }
      stored.current = done.after;
      // What was picked again meanwhile is still a pick; its own call follows.
      picks.current = filterPicks(picks.current, picks.current.clearingAccountId !== sent.clearingAccountId, (k, d) => !same(d, sent.kinds[k]));
      setError(null);
      if (more !== null) days.current = null;
      if (sent.clearingAccountId !== undefined || more !== null) {
        hold(false);
        setAsked((n) => n + 1);
      }
      redraw();
      if (more === null && same(done.after, done.before)) return;
      // Days nobody had told have no way back: the list told now stands.
      if (more !== null && done.days === null) {
        onStored?.(null);
        return;
      }
      const back = wayBack(done.before, sent);
      const daysBack = more !== null && done.days !== null ? { clearingDays: done.days } : null;
      const undo = async (): Promise<Err | null> => {
        const run = chain.current.then(() => apply(back, daysBack));
        chain.current = run.catch(() => undefined);
        const undone = await run;
        if (undone !== null && 'ok' in undone) return undone;
        onStored?.(null);
        return null;
      };
      onStored?.(done.existed ? undo : null);
    });
  };

  const edit = (next: Picks) => {
    setSaved(false);
    picks.current = next;
    redraw();
    if (live) flush();
  };
  const setKind = (k: SettlementKind, patch: Partial<KindDraft>) => edit({ ...picks.current, kinds: { ...picks.current.kinds, [k]: { ...draft.kinds[k], ...patch } } });

  const complete = draft.clearingAccountId !== '' && SETTLEMENT_KINDS.every((k) => bookable(draft.kinds[k]));

  const save = async (more: DaysTaken | null = null) => {
    setBusy(true);
    setError(null);
    setSaved(false);
    const body = await send(draft, more);
    setBusy(false);
    if (isErr(body) && more === null && ASKS_FOR_A_DAY.includes(body.error)) {
      hold(true);
      return;
    }
    if (isErr(body)) {
      setError(body);
      return;
    }
    hold(false);
    setAsked((n) => n + 1);
    setSaved(true);
    onSaved?.();
  };

  return (
    <form
      className={live ? 'settlement-template settlement-template--live' : 'settlement-template'}
      aria-label={t('settlementTemplate.label', { system, processor })}
      onSubmit={(e) => {
        e.preventDefault();
        if (!live && complete && !busy) void save();
      }}
    >
      {live ? null : (
        <h3 className="settlement-template-title">
          {system} · {processor}
        </h3>
      )}
      {error !== null && (
        <ErrorBanner
          message={`${live ? `${t('settlementTemplate.notStored')} ` : ''}${refusalText(t, error, { own: 'settlementTemplate.refusal', known: TEMPLATE_REFUSALS })}`}
          onRetry={live && !(TEMPLATE_REFUSALS as readonly string[]).includes(error.error) ? flush : undefined}
        />
      )}
      <div className="settlement-template-clearing">
        <span id={`${id}-clearing`}>{t('settlementTemplate.clearing')}</span>
        <Select
          id={`${id}-clearing-select`}
          ariaLabel={t('settlementTemplate.clearing')}
          value={draft.clearingAccountId}
          placeholder={t('settlementTemplate.pick')}
          options={balanceAccounts}
          disabled={busy}
          onChange={(v) => {
            hold(false);
            edit({ ...picks.current, clearingAccountId: v });
          }}
        />
      </div>
      {(waiting || picks.current.clearingAccountId === undefined) && stored.current.clearingAccountId !== '' && (
        <ClearingDays
          key={waiting ? draft.clearingAccountId : ''}
          workspaceId={workspaceId}
          system={system}
          processor={processor}
          next={waiting ? draft.clearingAccountId : undefined}
          numberOf={(accountId) => accounts.find((a) => a.id === accountId)?.number ?? accountId}
          version={asked}
          busy={busy}
          onTake={(taken) => {
            if (!live) void save(taken);
            else {
              days.current = taken;
              flush();
            }
          }}
          onMoved={onMoved}
          saidBeside={saidBeside}
        />
      )}
      <table className="settlement-template-kinds">
        <caption className="visually-hidden">{t('settlementTemplate.kinds')}</caption>
        <thead>
          <tr>
            <th scope="col">{t('settlementTemplate.col.kind')}</th>
            <th scope="col">{t('settlementTemplate.col.action')}</th>
            <th scope="col">{t('settlementTemplate.col.account')}</th>
            <th scope="col">{t('settlementTemplate.col.taxCode')}</th>
          </tr>
        </thead>
        <tbody>
          {SETTLEMENT_KINDS.map((k) => {
            const d = draft.kinds[k];
            const kindLabel = t(`settlementTemplate.kind.${k}`);
            return (
              <tr key={k} data-kind={k}>
                <th scope="row">{kindLabel}</th>
                <td>
                  <Select ariaLabel={`${kindLabel}: ${t('settlementTemplate.col.action')}`} value={d.action} options={actionOptions(k)} disabled={busy} onChange={(v) => setKind(k, { action: v as Action })} />
                </td>
                <td>
                  {d.action === 'book' && (
                    <Select
                      ariaLabel={`${kindLabel}: ${t('settlementTemplate.col.account')}`}
                      value={d.accountId}
                      placeholder={t('settlementTemplate.pick')}
                      options={contraAccounts}
                      disabled={busy}
                      invalid={d.accountId === ''}
                      onChange={(v) => setKind(k, { accountId: v })}
                    />
                  )}
                </td>
                <td>
                  {d.action === 'book' && (
                    <Select ariaLabel={`${kindLabel}: ${t('settlementTemplate.col.taxCode')}`} value={d.taxCode} options={codeOptions} disabled={busy} onChange={(v) => setKind(k, { taxCode: v })} />
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {live ? null : <div className="settlement-template-actions">
        <button type="submit" className="btn btn--primary btn--sm" aria-disabled={!complete || busy}>
          {t('settlementTemplate.save')}
        </button>
        {onCancel !== undefined && (
          <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={onCancel}>
            {t('settlementTemplate.cancel')}
          </button>
        )}
        {saved && (
          <span role="status" className="settlement-template-saved">
            {t('settlementTemplate.saved')}
          </span>
        )}
      </div>}
    </form>
  );
}
