/**
 * D243 R02, THE KASSENSTURZ TAB of `/kasse`, layout A "Liste mit Zeile": the counts of the Kasse, the open ones above
 * and the closed days apart (read-only, GeBüV Art. 7); a row opens in place with its denominations, reason, entry,
 * the Z report downloads, and the close, reopen and confirm acts. The count form is the Swiss note and coin grid
 * with a live sum, the expected balance beside it (withheld under a blind count) and the difference.
 *
 * Every figure is the engine's: the form sums the pieces for display only, and `record_cash_count` computes the
 * counted total, the expected balance and the difference itself. Settings live on the settings screen.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ownsWording, refusalText } from '../../../components/states/refusalText';

import { useI18n, formatMoney, formatDate } from '../../../i18n';
import { CAP, useCan } from '../../../lib/capabilities';
import { useClient } from '../../../lib/client-context';
import { isErr } from '../../../lib/client';
import { useWorkspaceId } from '../../../app/workspace';
import { IconButton } from '../../../components/IconButton';
import { DataTable, type DataTableColumn, type DataTableGroup } from '../../../components/DataTable';
import { EmptyState } from '../../../components/states/EmptyState';
import { Field } from '../../../components/Field';
import { Status } from '../../../components/Status';
import { ArrowAnGlyph } from '../../../components/icons';
import { CheckGlyph } from '../../../components/states/glyphs';
import { KasseAmount } from '../Kassenbuch/KasseAmount';
import { Provenance } from '../../../components/Provenance';
import { ActionFeedback } from '../../../components/ActionFeedback';
import './Kassensturz.css';
import '../phone.css';

/** The Swiss series in Rappen (the engine's `CHF_DENOMINATIONS_MINOR`). */
export const NOTES = [100_000, 20_000, 10_000, 5_000, 2_000, 1_000] as const;
export const COINS = [500, 200, 100, 50, 20, 10, 5] as const;

export interface CountDto {
  id: string;
  registerId: string;
  businessDay: string;
  countedAt: string;
  denominations: Record<string, number> | null;
  countedMinor: number;
  expectedMinor: number;
  differenceMinor: number;
  reason: string | null;
  differenceEntryId: string | null;
  correctsCountId: string | null;
  confirmed: boolean;
  /** The member seat that counted (the engine's `created_by`). */
  createdBy?: string | null;
  /**
   * D248: what the engine says the count is (`countStatus` in `src/core/cash/count/standing.ts`): `booked` (it posted
   * its difference), `evidence` (no entry of its own: a zero difference or a back-dated count) or `reversed` (it no
   * longer stands and offers no reversal). The Studio reads it and never decides it from the other fields.
   */
  status?: 'booked' | 'evidence' | 'reversed';
}

interface DayDto {
  businessDay: string;
  closed: boolean;
  zNumbers: number[];
  reopenings: { reason: string | null }[];
}

/**
 * D248 round 6: a cash refusal with the details the engine sends. Every named one is said with its remedy, from
 * these details (a carrier count, the later count, the closed or open days), never from the code alone.
 */
export interface CashRefusal {
  error: string;
  day?: string;
  laterDay?: string;
  laterCountId?: string;
  reopenDays?: string[];
  reopenBlocked?: boolean;
  carrierCountId?: string;
  carrierDay?: string;
  unbookedCountIds?: string[];
  openDays?: string[];
  dependentDays?: string[];
  dependentCountIds?: string[];
  period?: string;
  /** The count the close just tried inline (undone with the refusal). */
  inline?: boolean;
  /**
   * D248 round 7: the ONE act the engine accepts next on the way to the remedy (it runs the verb's own checks), or,
   * when none is possible, what must change first. The Studio offers exactly this act and never guesses one.
   */
  act?: { verb: 'reverse_cash_count'; registerId: string; registerName: string; countId: string; day: string } | { verb: 'reopen_cash_day'; registerId: string; registerName: string; day: string };
  actBlocked?: 'cash.day_reopen' | 'period_locked' | 'rights';
  /** With `actBlocked: rights`: the right the act needs (`cash.count` to reverse, `cash.close` to reopen). */
  actCapability?: string;
}

/** The one act the Studio offers beside a refusal: the engine's `act`, as a reversal or a reopening to start. */
export type CashRemedy = { kind: 'reverse'; countId: string; day: string } | { kind: 'reopen'; registerId: string; day: string };

/** Which wording a refusal's situation takes: a variant named by its details, else its code. */
export function refusalVariant(b: CashRefusal): string {
  if (b.error === 'count_required' && b.unbookedCountIds !== undefined) {
    if (b.inline === true) return 'count_required_inline';
    return b.carrierDay !== undefined ? 'count_required_carrier' : 'count_required_unbooked';
  }
  return b.error;
}

/** The display sum of a piece map (the engine recomputes it). */
export function sumPieces(pieces: Record<string, number>): number {
  return Object.entries(pieces).reduce((s, [face, n]) => s + Number(face) * (Number.isFinite(n) ? n : 0), 0);
}

function face(minor: number): string {
  return minor >= 100 ? String(minor / 100) : (minor / 100).toFixed(2);
}

function newKey(): string {
  return crypto.randomUUID();
}

function download(name: string, mime: string, body: string, base64: boolean): void {
  const bytes = base64 ? Uint8Array.from(atob(body), (c) => c.charCodeAt(0)) : new TextEncoder().encode(body);
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export interface KassensturzProps {
  registerId?: string;
  hideClosed?: boolean;
  /** The Kasse's Wechselgeld: what stays in the Kasse after the count (the rest goes to the Tresor). */
  floatMinor?: number;
  /** The Kasse's own ledger account, number and name, for the Differenz posting line. */
  cashAccount?: { number: string; name?: string };
  /** Account number to its name, from the chart. */
  accountNames?: Readonly<Record<string, string>>;
  /**
   * The page's toolbar (layout A), given the tab's main act: «Kasse zählen» then sits at the end of the Kasse's row
   * instead of on a row of its own.
   */
  bar?: (act: ReactNode) => ReactNode;
}

export function Kassensturz({ registerId, hideClosed = false, floatMinor, cashAccount, accountNames = {}, bar }: KassensturzProps) {
  const { t, tStrict } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [counts, setCounts] = useState<CountDto[]>([]);
  const [days, setDays] = useState<DayDto[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [pieces, setPieces] = useState<Record<string, number>>({});
  const [reason, setReason] = useState('');
  const [expected, setExpected] = useState<number | null>(null);
  const [blind, setBlind] = useState(false);
  const [currency, setCurrency] = useState('CHF');
  const [reopenFor, setReopenFor] = useState<string | null>(null);
  const [reopenReason, setReopenReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  // The open day's count can be corrected before it is confirmed: the pieces as typed, per count id.
  const [edits, setEdits] = useState<Record<string, Record<string, number>>>({});
  const [diffReasons, setDiffReasons] = useState<Record<string, string>>({});
  const [diffAccount, setDiffAccount] = useState<string | null>(null);
  // D248: under `cash.backdated_count = allow_with_reason` a count before a later one needs its audited reason.
  const [backdatedAllowed, setBackdatedAllowed] = useState(false);
  const [overrideReason, setOverrideReason] = useState('');
  // D248: «Kassensturz stornieren» from the row's overflow: the count it reverses, its reason, the success toast.
  const [reverseFor, setReverseFor] = useState<string | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const override = backdatedAllowed && overrideReason.trim() !== '' ? { overrideReason: overrideReason.trim() } : {};
  const reg = registerId === undefined ? {} : { registerId };

  // The account a difference books on (`cash.difference_account`, 6700 by default), for the posting line.
  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void client.call('settings_get', { workspaceId, key: 'cash.backdated_count' }).then((res) => {
      if (!live || res === undefined || res.body === undefined || isErr(res.body)) return;
      setBackdatedAllowed((res.body as { setting?: { value?: unknown } }).setting?.value === 'allow_with_reason');
    });
    void client.call('settings_get', { workspaceId, key: 'cash.difference_account' }).then((res) => {
      if (!live || res === undefined || res.body === undefined || isErr(res.body)) return;
      const v = (res.body as { setting?: { value?: unknown } }).setting?.value;
      setDiffAccount(typeof v === 'string' && v !== '' ? v : null);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  // D248 round 8 (F8): the acts are gated by the rights their verbs check at the boundary (as on the other Kasse screens).
  const canCount = useCan(CAP.cashCount);
  const canClose = useCan(CAP.cashClose);
  // D248 round 6: the act a refusal offers (reverse the carrier or the later count, reopen a day, close an earlier day).
  const [remedy, setRemedy] = useState<CashRemedy | null>(null);

  /**
   * Say a refusal from its details: its situation, then the one next step the engine named (`act`, or what must change
   * first, `actBlocked`), and offer exactly that act. The Studio never derives a step of its own.
   */
  const refuse = useCallback(
    (body: unknown, fallbackDay?: string) => {
      const b = body as CashRefusal;
      const variant = refusalVariant(b);
      const code = ownsWording('kassensturz.error', variant) ? variant : b.error;
      const days = (xs: string[] | undefined) => (xs ?? []).map(formatDate).join(', ');
      const day = b.day ?? fallbackDay;
      // The situation, then the one next step: the engine's act, or what must change first. Never a step of our own.
      const situation = refusalText(tStrict, { ...(body as Record<string, unknown>), ok: false, error: code } as never, {
        own: 'kassensturz.error',
        params: {
          day: day === undefined ? '' : formatDate(day),
          laterDay: b.laterDay === undefined ? '' : formatDate(b.laterDay),
          carrierDay: b.carrierDay === undefined ? '' : formatDate(b.carrierDay),
          reopenDays: days(b.reopenDays),
          closedDays: days((b.reopenDays ?? []).length > 0 ? b.reopenDays : day === undefined ? [] : [day]),
          dependentDays: days(b.dependentDays),
          period: b.period ?? '',
        },
        fallback: 'kassensturz.error.generic',
        fallbackParams: { code: b.error },
      });
      const step =
        b.act?.verb === 'reverse_cash_count'
          ? t('kassensturz.next.reverse', { day: formatDate(b.act.day), kasse: b.act.registerName })
          : b.act?.verb === 'reopen_cash_day'
            ? t('kassensturz.next.reopen', { day: formatDate(b.act.day), kasse: b.act.registerName })
            : b.actBlocked === 'cash.day_reopen'
              ? t('kassensturz.next.dayReopen')
              : b.actBlocked === 'period_locked'
                ? t('kassensturz.next.periodLocked')
                : b.actBlocked === 'rights'
                  ? t('kassensturz.next.rights', { right: t(b.actCapability === 'cash.close' ? 'kassensturz.right.close' : 'kassensturz.right.count') })
                  : '';
      setNotice(null);
      setError(step === '' ? situation : `${situation} ${step}`);
      // The act button opens the reversal or the reopening of exactly the engine's act (its reason box needs the row).
      let next: CashRemedy | null = null;
      // Only on this screen's Kasse (the act names its own), and only for a person who holds the verb's right.
      if (b.act?.verb === 'reverse_cash_count' && canCount) {
        const { countId, registerId: kasse } = b.act;
        const c = counts.find((x) => x.id === countId && x.registerId === kasse && x.status !== 'reversed');
        if (c !== undefined) next = { kind: 'reverse', countId: c.id, day: c.businessDay };
      } else if (b.act?.verb === 'reopen_cash_day' && canClose) {
        const { day: d, registerId: kasse } = b.act;
        if (counts.some((c) => c.businessDay === d && c.registerId === kasse)) next = { kind: 'reopen', registerId: kasse, day: d };
      }
      setRemedy(next);
    },
    [t, tStrict, counts, canCount, canClose],
  );
  const say = (body: unknown, fallbackDay?: string) => refuse(body, fallbackDay);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    const [c, d] = await Promise.all([
      client.call('list_cash_counts', { workspaceId, ...reg }),
      client.call('list_cash_days', { workspaceId, ...reg }),
    ]);
    if (!isErr(c.body)) setCounts((c.body as unknown as { counts: CountDto[] }).counts);
    if (!isErr(d.body)) {
      const b = d.body as unknown as { closed: DayDto[]; open: DayDto[] };
      setDays([...b.closed, ...b.open]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, registerId]);

  useEffect(() => {
    void load();
  }, [load]);

  const openForm = async () => {
    setFormOpen(true);
    setPieces({});
    setReason('');
    setError(null);
    if (workspaceId === null) return;
    const e = await client.call('cash_count_expected', { workspaceId, ...reg });
    if (!isErr(e.body)) {
      const b = e.body as unknown as { expectedMinor: number | null; blind: boolean; currency: string };
      setExpected(b.expectedMinor);
      setBlind(b.blind);
      setCurrency(b.currency);
    }
  };

  const total = sumPieces(pieces);
  const dayOf = useMemo(() => new Map(days.map((d) => [d.businessDay, d])), [days]);

  const save = async () => {
    if (workspaceId === null) return;
    const denominations = Object.fromEntries(Object.entries(pieces).filter(([, n]) => n > 0));
    const r = await client.call('record_cash_count', {
      workspaceId,
      ...reg,
      denominations,
      ...(reason.trim() === '' ? {} : { reason: reason.trim() }),
      ...override,
      idempotencyKey: newKey(),
    });
    if (isErr(r.body)) return say(r.body);
    setFormOpen(false);
    setError(null);
    setRemedy(null);
    await load();
  };

  const act = async (action: string, input: Record<string, unknown>) => {
    if (workspaceId === null) return;
    const r = await client.call(action, { workspaceId, ...reg, ...input, idempotencyKey: newKey() });
    if (isErr(r.body)) return say(r.body);
    setError(null);
    setRemedy(null);
    setReopenFor(null);
    setReopenReason('');
    await load();
  };

  const zDownload = async (day: string, format: 'pdf' | 'csv') => {
    if (workspaceId === null) return;
    const r = await client.call('cash_z_report', { workspaceId, ...reg, day, format });
    if (isErr(r.body)) return say(r.body);
    const b = r.body as unknown as { filename: string; mime: string; contentBase64?: string; content?: string };
    download(b.filename, b.mime, b.contentBase64 ?? b.content ?? '', b.contentBase64 !== undefined);
  };

  const open = counts.filter((c) => dayOf.get(c.businessDay)?.closed !== true);
  const closed = counts.filter((c) => dayOf.get(c.businessDay)?.closed === true);

  /** An account as number and name, the name once (the owner rule). */
  const accountLabel = (n: string | undefined | null): string => (n == null ? '' : accountNames[n] !== undefined ? `${n} ${accountNames[n]}` : n);

  /**
   * D248: reverse one count. The engine reverses its difference on the count's own day and marks it reversed; a
   * refusal names its remedy (a later count first, a back-dated count resting on it first, a closed day reopened, a locked
   * period unlocked).
   */
  const reverse = async (c: CountDto) => {
    if (workspaceId === null) return;
    const r = await client.call('reverse_cash_count', { workspaceId, countId: c.id, reason: reverseReason.trim(), idempotencyKey: newKey() });
    if (isErr(r.body)) {
      refuse(r.body, c.businessDay);
      return;
    }
    setError(null);
    setRemedy(null);
    setReverseFor(null);
    setReverseReason('');
    setNotice(t('kassensturz.reversedNotice', { day: formatDate(c.businessDay) }));
    await load();
  };

  /** Record a correcting count for an unconfirmed day: the engine recomputes total, Soll and Differenz. */
  const correct = async (c: CountDto) => {
    if (workspaceId === null) return;
    const denominations = Object.fromEntries(Object.entries(edits[c.id] ?? {}).filter(([, n]) => n > 0));
    const why = (diffReasons[c.id] ?? c.reason ?? '').trim();
    const r = await client.call('record_cash_count', {
      workspaceId,
      registerId: c.registerId,
      day: c.businessDay,
      denominations,
      correctsCountId: c.id,
      ...(why === '' ? {} : { reason: why }),
      ...override,
      idempotencyKey: newKey(),
    });
    if (isErr(r.body)) return say(r.body);
    setEdits((e) => {
      const next = { ...e };
      delete next[c.id];
      return next;
    });
    setError(null);
    await load();
  };

  /**
   * A count opened below its row (the pick): the six figures in one strip, one line per denomination (face, the
   * count as a field, its subtotal), the reason and the posting line of the Differenz, then the acts: «Bestätigen»
   * the one brass act (it confirms the count and its Differenz entry), «Tag abschliessen» and the Z-Bericht.
   */
  const detail = (c: CountDto) => {
    const day = dayOf.get(c.businessDay);
    const isClosed = day?.closed === true;
    const z = day?.zNumbers.at(-1);
    const editable = !isClosed && !c.confirmed && canCount;
    const shown = edits[c.id] ?? c.denominations ?? {};
    const changed = edits[c.id] !== undefined;
    const counted = changed ? sumPieces(shown) : c.countedMinor;
    const diff = counted - c.expectedMinor;
    const faces = [...NOTES, ...COINS].filter((f) => editable || (shown[String(f)] ?? 0) > 0);
    const stays = floatMinor ?? null;
    const toSafe = stays === null ? null : Math.max(0, counted - stays);
    const shortfall = diff < 0;
    const [soll, haben] = shortfall ? [diffAccount, cashAccount?.number] : [cashAccount?.number, diffAccount];
    const time = c.countedAt.length >= 16 ? c.countedAt.slice(11, 16) : '';
    return (
      <div className="kassensturz__detail" role="region" aria-label={formatDate(c.businessDay)}>
        <dl className="kassensturz__figs">
          <div>
            <dt>{t('kassensturz.expected')}</dt>
            <dd>{formatMoney(c.expectedMinor, currency)}</dd>
          </div>
          <div>
            <dt>{t('kassensturz.counted')}</dt>
            <dd>{formatMoney(counted, currency)}</dd>
          </div>
          <div>
            <dt>{t('kassensturz.difference')}</dt>
            <dd className={diff === 0 ? 'kassensturz__dim' : ''}>
              <KasseAmount minor={diff} currency={currency} plus />
            </dd>
          </div>
          {stays !== null ? (
            <div>
              <dt>{t('kassensturz.stays')}</dt>
              <dd>{formatMoney(stays, currency)}</dd>
            </div>
          ) : null}
          {toSafe !== null ? (
            <div>
              <dt>{t('kassensturz.toSafe')}</dt>
              <dd>{formatMoney(toSafe, currency)}</dd>
            </div>
          ) : null}
        </dl>
        {/* Who counted, through the shared Provenance line: the seat named by the roster, never its raw id. */}
        <Provenance
          origin={c.createdBy != null && c.createdBy !== '' ? 'human' : 'unknown'}
          actor={c.createdBy ?? null}
          action={time !== '' ? t('kassensturz.countedAction', { time }) : t('kassensturz.countedActionNoTime')}
          timestamp={c.countedAt}
        />
        {faces.length > 0 ? (
          <div className="kassensturz__dgrid">
            {faces.map((f) => {
              const n = shown[String(f)] ?? 0;
              return (
                <label key={f} className="kassensturz__den">
                  <span className="t-num">{face(f)}</span>
                  <input
                    className="field t-num"
                    type="number"
                    min={0}
                    inputMode="numeric"
                    aria-label={t('kassensturz.pieces', { face: face(f) })}
                    readOnly={!editable}
                    value={n === 0 && editable ? '' : n}
                    onChange={(e) => {
                      const v = Math.max(0, Math.trunc(Number(e.target.value) || 0));
                      setEdits((all) => ({ ...all, [c.id]: { ...(all[c.id] ?? c.denominations ?? {}), [String(f)]: v } }));
                    }}
                  />
                  <span className="t-num kassensturz__dim">{formatMoney(f * n, currency)}</span>
                </label>
              );
            })}
          </div>
        ) : null}
        {diff !== 0 ? (
          <>
            {editable ? (
              <Field label={t('kassensturz.diffReason')} size="full">
                <input className="field" value={diffReasons[c.id] ?? c.reason ?? ''} onChange={(e) => setDiffReasons((r) => ({ ...r, [c.id]: e.target.value }))} />
              </Field>
            ) : c.reason !== null ? (
              <p className="kassensturz__line">{c.reason}</p>
            ) : null}
            {soll != null && haben != null ? (
              <div className="kassensturz__booking" aria-label={t('kassensturz.entry')}>
                <span className="kassensturz__dim">{t('kassensturz.difference')}</span>
                <span>{accountLabel(soll)}</span>
                <ArrowAnGlyph size={14} aria-hidden="true" className="kassensturz__dim" />
                <span>{haben === cashAccount?.number && cashAccount?.name !== undefined ? `${haben} ${cashAccount.name}` : accountLabel(haben)}</span>
                <span className="t-num">{formatMoney(Math.abs(diff), currency)}</span>
              </div>
            ) : null}
          </>
        ) : null}
        {c.correctsCountId !== null && <p className="kassensturz__line kassensturz__dim">{t('kassensturz.corrects')}</p>}
        {day?.reopenings.map((o, i) => (
          <p key={i} className="kassensturz__line kassensturz__dim">
            {t('kassensturz.reopened', { reason: o.reason ?? '' })}
          </p>
        ))}
        <div className="kassensturz__acts">
          {!canCount ? null : changed ? (
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => void correct(c)}>
              {t('kassensturz.correct')}
            </button>
          ) : !c.confirmed ? (
            <button type="button" className="btn btn--primary btn--sm" onClick={() => void act('confirm_cash_count', { countId: c.id })}>
              <CheckGlyph aria-hidden="true" /> {t('kassensturz.confirm')}
            </button>
          ) : null}
          {!isClosed && canClose ? (
            <button type="button" className="btn btn--secondary btn--sm" disabled={changed} onClick={() => void act('close_cash_day', { registerId: c.registerId, day: c.businessDay })}>
              {t('kassensturz.closeDay')}
            </button>
          ) : null}
          {isClosed && z !== undefined && (
            <>
              <IconButton icon="download" name={t('kassensturz.zPdf')} context={t('kassensturz.zContext', { n: z })} onClick={() => void zDownload(c.businessDay, 'pdf')} />
              <IconButton icon="download" name={t('kassensturz.zCsv')} context={t('kassensturz.zContext', { n: z })} onClick={() => void zDownload(c.businessDay, 'csv')} />
              {canClose && <IconButton icon="restore" name={t('kassensturz.reopen')} context={t('kassensturz.reopenContext')} onClick={() => setReopenFor(c.businessDay)} />}
            </>
          )}
        </div>
        {reverseFor === c.id && c.status !== 'reversed' && (
          <div className="kassensturz__reopen" role="group" aria-label={t('kassensturz.reverse')}>
            <p className="kassensturz__line">
              {c.status !== 'booked'
                ? t('kassensturz.reverseAskZero', { day: formatDate(c.businessDay) })
                : t('kassensturz.reverseAsk', { day: formatDate(c.businessDay), amount: formatMoney(c.differenceMinor, currency) })}
            </p>
            <input className="field" aria-label={t('kassensturz.reason')} placeholder={t('kassensturz.reason')} value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} />
            <button type="button" className="btn btn--secondary btn--sm" disabled={reverseReason.trim() === ''} onClick={() => void reverse(c)}>
              {t('kassensturz.reverse')}
            </button>
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setReverseFor(null)}>
              {t('kassensturz.cancel')}
            </button>
          </div>
        )}
        {reopenFor === c.businessDay && (
          <div className="kassensturz__reopen">
            <input className="field" aria-label={t('kassensturz.reason')} placeholder={t('kassensturz.reason')} value={reopenReason} onChange={(e) => setReopenReason(e.target.value)} />
            <button type="button" className="btn btn--secondary btn--sm" disabled={reopenReason.trim() === ''} onClick={() => void act('reopen_cash_day', { registerId: c.registerId, day: c.businessDay, reason: reopenReason.trim() })}>
              {t('kassensturz.reopenConfirm')}
            </button>
          </div>
        )}
      </div>
    );
  };

  /** Layout A's columns: Datum, Zustand, Soll, Gezählt, Differenz and the Z number of a closed day. */
  const columns: DataTableColumn<CountDto>[] = [
    { key: 'day', header: t('kassensturz.col.day'), render: (c) => <span data-ph="a">{formatDate(c.businessDay)}</span> },
    {
      key: 'state',
      header: t('kassensturz.col.state'),
      render: (c) => {
        const st = c.status === 'reversed' ? 'reversed' : dayOf.get(c.businessDay)?.closed === true ? 'closed' : c.confirmed ? 'counted' : 'confirm';
        // The state is a glyph and its word, never colour alone (DESIGN Status).
        return (
          <span data-ph="c" className="kassensturz__state">
            <Status kind={st === 'closed' || st === 'reversed' ? 'inactive' : st === 'counted' ? 'success' : 'warn'} label={t(`kassensturz.state.${st}`)} />
          </span>
        );
      },
    },
    { key: 'expected', header: t('kassensturz.expected'), numeric: true, render: (c) => formatMoney(c.expectedMinor, currency) },
    { key: 'counted', header: t('kassensturz.counted'), numeric: true, render: (c) => formatMoney(c.countedMinor, currency) },
    {
      key: 'difference',
      header: t('kassensturz.difference'),
      numeric: true,
      render: (c) =>
        c.differenceMinor === 0 ? (
          <span data-ph="b" className="kassensturz__dim">
            {formatMoney(0, currency)}
          </span>
        ) : (
          <span data-ph="b">
            <KasseAmount minor={c.differenceMinor} currency={currency} plus />
          </span>
        ),
    },
    {
      key: 'z',
      header: t('kassensturz.col.z'),
      render: (c) => {
        const day = dayOf.get(c.businessDay);
        const z = day?.zNumbers.at(-1);
        return z !== undefined && day?.closed === true ? (
          <span data-ph="d" className="kassensturz__dim">
            {t('kassensturz.zNumber', { n: z })}
          </span>
        ) : (
          ''
        );
      },
    },
  ];

  const groups: DataTableGroup<CountDto>[] = [
    ...(open.length > 0 ? [{ key: 'open', header: <h3 className="kassensturz__group">{t('kassensturz.open')}</h3>, rows: open }] : []),
    ...(closed.length > 0 && !hideClosed ? [{ key: 'closed', header: <h3 className="kassensturz__group">{t('kassensturz.closedDays')}</h3>, rows: closed }] : []),
  ];

  const grid = (faces: readonly number[], label: string) => (
    <fieldset className="kassensturz__grid">
      <legend>{label}</legend>
      {faces.map((f) => (
        <label key={f}>
          <span>{face(f)}</span>
          <input
            className="field t-num"
            type="number"
            min={0}
            inputMode="numeric"
            aria-label={t('kassensturz.pieces', { face: face(f) })}
            value={pieces[String(f)] ?? ''}
            onChange={(e) => {
              const n = Math.max(0, Math.trunc(Number(e.target.value) || 0));
              setPieces((p) => ({ ...p, [String(f)]: n }));
            }}
          />
        </label>
      ))}
    </fieldset>
  );

  return (
    <section className="kassensturz kasse-ph" aria-label={t('kassensturz.title')}>
      {bar !== undefined ? (
        bar(
          <span className="kasse-bar__act">
            {canCount && <IconButton icon="add" name={t('kassensturz.count')} context={t('kassensturz.countContext')} onClick={() => void openForm()} />}
          </span>,
        )
      ) : (
        <div className="kassensturz__head">
          {canCount && <IconButton icon="add" name={t('kassensturz.count')} context={t('kassensturz.countContext')} onClick={() => void openForm()} />}
        </div>
      )}
      {notice !== null && <ActionFeedback tone="success" message={notice} onDismiss={() => setNotice(null)} dismissLabel={t('kassensturz.cancel')} />}
      {error !== null && (
        <p role="alert" className="kassensturz__error">
          {error}
        </p>
      )}
      {error !== null && remedy !== null && (
        <div className="kassensturz__remedy">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => {
              const r = remedy;
              setRemedy(null);
              if (r.kind === 'reverse') {
                setReverseFor(r.countId);
                setReverseReason('');
                setSelected(r.countId);
              } else if (r.kind === 'reopen') {
                setReopenFor(r.day);
                setReopenReason('');
                setSelected(counts.find((c) => c.businessDay === r.day && c.registerId === r.registerId)?.id ?? null);
              }
            }}
          >
            {t(remedy.kind === 'reverse' ? 'kassensturz.remedy.reverse' : 'kassensturz.remedy.reopen', { day: formatDate(remedy.day) })}
          </button>
        </div>
      )}
      {formOpen && (
        <form
          className="kassensturz__form"
          aria-label={t('kassensturz.count')}
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {grid(NOTES, t('kassensturz.notes'))}
          {grid(COINS, t('kassensturz.coins'))}
          <dl className="kassensturz__sums">
            <div>
              <dt>{t('kassensturz.counted')}</dt>
              <dd data-testid="kassensturz-total">{formatMoney(total, currency)}</dd>
            </div>
            <div>
              <dt>{t('kassensturz.expected')}</dt>
              <dd data-testid="kassensturz-expected">{expected === null ? (
                blind ? (
                  <span className="kassensturz__dim" title={t('kassensturz.blind')} aria-label={t('kassensturz.blind')}>
                    –
                  </span>
                ) : (
                  ''
                )
              ) : (
                formatMoney(expected, currency)
              )}</dd>
            </div>
            {expected !== null && (
              <div>
                <dt>{t('kassensturz.difference')}</dt>
                <dd data-testid="kassensturz-difference">
                  <KasseAmount minor={total - expected} currency={currency} plus />
                </dd>
              </div>
            )}
          </dl>
          <input className="field" aria-label={t('kassensturz.reason')} placeholder={t('kassensturz.reason')} value={reason} onChange={(e) => setReason(e.target.value)} />
          {backdatedAllowed ? (
            <input className="field" aria-label={t('kassensturz.overrideReason')} placeholder={t('kassensturz.overrideReason')} title={t('kassensturz.overrideReasonHint')} value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} />
          ) : null}
          <div className="kassensturz__acts">
            <IconButton icon="done" type="submit" name={t('kassensturz.save')} context={t('kassensturz.saveContext')} />
            <IconButton icon="close" name={t('kassensturz.cancel')} context={t('kassensturz.countContext')} onClick={() => setFormOpen(false)} />
          </div>
        </form>
      )}
      {counts.length === 0 && !formOpen && (
        <EmptyState title={t('kassensturz.empty')} hint={t('kassensturz.emptyHint')} {...(canCount ? { action: { label: t('kassensturz.count'), onClick: () => void openForm() } } : {})} />
      )}
      {groups.length > 0 ? (
        <DataTable<CountDto>
          columns={columns}
          groups={groups}
          rowKey={(c) => c.id}
          caption={t('kassensturz.title')}
          rowClassName={(c) => (dayOf.get(c.businessDay)?.closed === true ? 'kassensturz__row--closed' : undefined)}
          expand={{ label: (c) => formatDate(c.businessDay), render: detail, openKey: selected, onOpenChange: setSelected }}
          rowActions={(c) =>
            c.status === 'reversed' || !canCount
              ? []
              : [
                  {
                    key: 'reverse',
                    label: t('kassensturz.reverse'),
                    onSelect: () => {
                      setReverseFor(c.id);
                      setReverseReason('');
                      setSelected(c.id);
                    },
                  },
                ]
          }
          rowActionsLabel={(c) => t('kassensturz.rowActions', { day: formatDate(c.businessDay) })}
        />
      ) : null}
    </section>
  );
}
