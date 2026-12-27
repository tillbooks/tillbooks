/**
 * What a person does with the goods at one place, right in the opened row: Umlagern, Sperren or Freigeben, Zählen,
 * Korrigieren, or «Prüfen und einbuchen» for goods in inspection. Each act is one of today's checked verbs; none of them
 * changes a figure here: each goes over the item's desk (`lib/desk.ts`), one at a time, and the page reads its figures again
 * at its end. Umlagern and Korrigieren book through `useBook.ts`, the one way that also knows what to do when an answer never
 * comes.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { Link } from 'react-router-dom';

import { Field } from '../../../../components/Field';
import { Segmented } from '../../../../components/Segmented';
import { Select } from '../../../../components/Select';
import { refusalText } from '../../../../components/states';
import { Tooltip } from '../../../../components/Tooltip';
import { formatDate, useT } from '../../../../i18n';
import { ErrorBanner } from '../../../../components/states';
import type { Err } from '../../../../lib/client';
import type { Act, End, Say, Write, Writes } from '../../../../lib/desk';
import { ExchangeGlyph, HashGlyph, VOCABULARY } from '../../../../components/icons';
import { bookToday } from '../../../../lib/bookDay';
import { parseStockQty } from '../../../../lib/stockInput';
import { qtyText, qtyWith } from '../parts/qty';
import { useNarrow } from '../parts/TabRoom';
import { useLagerContext } from './context';
import { inspectionKey, type Bin } from './model';
import { FormButtons, useFirstField } from '../parts/Form';
import { Locked } from '../parts/Locked';
import { useHome, useItemRoom, useRests, useWrite } from '../parts/ItemRoom';
import { lost, refused, useCall } from '../parts/useCall';
import { goodsOf, useBook } from './useBook';
import { useLookAgain } from './useLager';

type Form = 'move' | 'count' | 'correct';
const ACT_GLYPH: Record<Form, ReactNode> = { move: <ExchangeGlyph size={14} />, count: <HashGlyph size={14} />, correct: <VOCABULARY.edit.glyph size={14} /> };

export function BinActs({ bin }: { bin: Bin }) {
  const t = useT();
  const { canWrite } = useLagerContext();
  const home = useHome();
  const box = useRef<HTMLDivElement>(null);
  const [form, setForm] = useState<Form | null>(null);
  const busy = useRests();
  // Everything moved away, or the figures are gone: whoever stood in this row stands on the card.
  useEffect(() => () => home(), [home]);
  if (bin.state === 'inspection')
    return (
      <div className="lager-acts lager-acts__row">
        <Accept bin={bin} />
        {bin.receipt === undefined ? null : <span className="lager-acts__quiet">{t('itemLager.receiptOf', { number: bin.receipt.number, day: formatDate(bin.receipt.day) })}</span>}
      </div>
    );
  const offered: Form[] = [...(bin.state === 'free' && bin.qty > 0 ? (['move'] as const) : []), ...(bin.serialId === null ? (['count', 'correct'] as const) : [])];
  const toggle = (f: Form) => setForm((now) => (now === f ? null : f));
  const word = (f: Form) => !offered.includes(f) ? null : !canWrite ? <Locked key={f} act={t(`itemLager.act.${f}`)} /> : (
    <button key={f} type="button" className="btn btn--secondary btn--sm lager-acts__act" aria-expanded={form === f} disabled={busy} onClick={() => toggle(f)}>
      {ACT_GLYPH[f]}
      {t(`itemLager.act.${f}`)}
    </button>
  );
  const close = () => {
    setForm(null);
    home(box);
  };
  return (
    <div ref={box} tabIndex={-1} className="lager-acts">
      <div className="lager-acts__row">
        {word('move')}
        {bin.lotId !== null && (bin.state === 'free' || bin.state === 'held' || (bin.state === 'archived' && bin.serialId === null)) ? <LotBlock lotId={bin.lotId} number={bin.lotNumber ?? ''} shown={bin.state === 'free' ? 'open' : bin.state} /> : null}
        {word('count')}
        {word('correct')}
      </div>
      {form === 'move' ? <MoveForm bin={bin} onClose={close} /> : null}
      {form === 'count' ? <CountForm bin={bin} onClose={close} /> : null}
      {form === 'correct' ? <CorrectForm bin={bin} onClose={close} /> : null}
    </div>
  );
}

/** Why it was refused, in words. */
function useWhyNot(bin?: Bin): (error: Err) => string {
  const t = useT();
  const { ahead } = useLagerContext();
  return (error) => {
    if (error.error === 'stock_changed') return t('itemLager.errors.stock_changed', { n: qtyText(Number(error.now)) });
    const available = error.error === 'insufficient_stock' && typeof error.available === 'number' ? error.available : null;
    // The page shows what lies there today; the engine also keeps what is already booked to leave later.
    const later = available !== null && bin !== undefined && available < bin.qty && ahead(bin) < 0;
    return refusalText(t, error, {
      own: 'itemLager.errors',
      ...(available === null ? {} : { keys: { insufficient_stock: later ? 'itemLager.errors.booked_later' : 'itemLager.errors.only_available' }, params: { n: qtyText(available) } }),
    });
  };
}
/** The name of an act on the goods at one place, which its refusal carries when its form is gone. */
const useNameOf = (act: string, bin: Pick<Bin, 'location' | 'number'>): string => `${[bin.location, bin.number].filter((x) => x !== null && x !== '').join(' ')}, ${useT()(`itemLager.act.${act}`)}`;

/** The refusal of a write, under its form. */
function Refused({ error, bin }: { error: Err | null; bin?: Bin }) {
  const why = useWhyNot(bin);
  return error === null ? null : (
    <p className="lager-acts__error" role="alert">
      {why(error)}
    </p>
  );
}

interface FormProps {
  bin: Bin;
  onClose: () => void;
}

// --- Umlagern --------------------------------------------------------------------------------------------------------

function MoveForm({ bin, onClose }: FormProps) {
  const t = useT();
  const { itemId, data, bins, unit } = useLagerContext();
  const book = useBook(itemId, bin);
  const write = useWrite();
  const name = useNameOf('move', bin);
  const why = useWhyNot(bin);
  const phone = useNarrow();
  // The places that hold the item come first, then every other place of the company.
  const targets = useMemo(() => {
    const holds = new Set(bins.map((b) => b.locationId));
    const own = data.locations.filter((l) => l.active && l.id !== bin.locationId);
    const name = (l: (typeof own)[number]) => {
      const site = data.warehouses.find((w) => w.id === l.warehouseId)?.name;
      return site === undefined ? l.name : `${site} · ${l.name}`;
    };
    return own.map((l) => ({ value: l.id, label: name(l), holds: holds.has(l.id) })).sort((a, b) => Number(b.holds) - Number(a.holds) || a.label.localeCompare(b.label, 'de-CH'));
  }, [bins, bin.locationId, data.locations, data.warehouses]);
  const [qty, setQty] = useState(String(bin.qty));
  const [to, setTo] = useState(targets[0]?.value ?? '');
  const n = parseStockQty(qty);
  const good = n !== null && n > 0 && n <= bin.qty;
  const first = useFirstField();
  const target = targets.find((x) => x.value === to);

  if (targets.length === 0) return <p className="lager-acts__quiet">{t('itemLager.move.nowhere')}</p>;
  return (
    <form
      className="ip-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!good || n === null || target === undefined) return;
        void write
          .run({
            name,
            why,
            act: ({ key, write: once, send }) => {
              const goods = { ...goodsOf(itemId, bin), qty: n };
              const back = crypto.randomUUID();
              return book({ write: once, send }, {
                verb: 'inventory_transfer',
                input: { ...goods, fromLocationId: bin.locationId, toLocationId: to },
                key,
                say: () => ({
                  text: t('itemLager.done.moved', { qty: qtyWith(n, unit), to: target.label }),
                  undo: async ({ send }) => {
                    const r = await send('inventory_transfer', { ...goods, fromLocationId: to, toLocationId: bin.locationId, idempotencyKey: back });
                    return refused(r) ? r : null;
                  },
                }),
              });
            },
          })
          .then((ended) => {
            if (ended === 'done') onClose();
          });
      }}
    >
      <Field label={t('itemLager.field.qty', { unit })} size="code" error={good || qty.trim() === '' ? undefined : t('itemLager.errors.only_available', { n: qtyText(bin.qty) })}>
        <input ref={first} className="field t-num" inputMode="numeric" value={qty} disabled={bin.serialId !== null} onChange={(e) => setQty(e.target.value)} />
      </Field>
      {targets.length <= 3 && !phone ? (
        <div className="form-row">
          <span className="ip-form__label">{t('itemLager.field.to')}</span>
          <Segmented label={t('itemLager.field.to')} options={targets} value={to} onChange={setTo} />
        </div>
      ) : (
        <Field label={t('itemLager.field.to')} size="name">
          <Select value={to} onChange={setTo} options={targets} />
        </Field>
      )}
      <FormButtons act={t('itemLager.act.move')} busy={write.busy} disabled={!good} onClose={onClose} />
      <Refused error={write.error} bin={bin} />
    </form>
  );
}

// --- Sperren, Freigeben -----------------------------------------------------------------------------------------------

type LotShown = 'open' | 'held' | 'archived';
/** The page has one word for a lot that was closed or archived. */
const holds = (shown: LotShown, status: string): boolean => status === shown || (shown === 'archived' && status === 'closed');
/** A lot is blocked or released as a whole, in every place it lies: the engine knows no part of a lot. */
export function LotBlock({ lotId, number, shown }: { lotId: string; number: string; /** The status the page shows: only that one is changed. */ shown: LotShown }) {
  const t = useT();
  const { canWrite } = useLagerContext();
  const home = useHome();
  const write = useWrite();
  const blocked = shown !== 'open';
  // A lot with goods cannot be closed again.
  const back = shown !== 'archived';
  const name = useNameOf(blocked ? 'release' : 'block', { location: number, number: null });
  const why = useWhyNot();
  const status = blocked ? 'open' : 'held';
  // Somebody else may have blocked it for a reason of their own, or found it expired: an act changes only the status it was asked for.
  const change = async ({ write: ask, send }: Writes, from: LotShown, to: 'open' | 'held', key: string, back = false): Promise<Err | null> => {
    const now = await ask('lot_get', { lotId });
    if (refused(now)) return lost(now) ? { ok: false, error: 'not_read' } : now;
    const { status: stands } = now.lot as { status: string };
    // Taken back already, and only the answer was lost.
    if (back && stands === to) return null;
    if (!holds(from, stands)) return { ok: false, error: 'lot_changed' };
    const res = await send('lot_set_status', { lotId, status: to, idempotencyKey: key });
    return refused(res) ? res : null;
  };
  // Held and let go: the padlock itself says «no right» (S18).
  const Mark = VOCABULARY[blocked ? 'resume' : 'pause'].glyph;
  if (!canWrite) return <Locked act={t(blocked ? 'itemLager.act.release' : 'itemLager.act.block')} />;
  return (
    <>
      <Tooltip content={t(blocked ? 'itemLager.block.releaseHint' : 'itemLager.block.blockHint', { lot: number })}>
        <button
          type="button"
          className="btn btn--secondary btn--sm lager-acts__act"
          disabled={write.rests}
          onClick={(e) => {
            // The second click of a double click meets the opposite act in the same place.
            if (e.detail > 1) return;
            void write
              .run({
                name,
                why,
                act: async ({ key, ...with_ }) => {
                  const res = await change(with_, shown, status, key);
                  if (res !== null) return { refused: res };
                  const backKey = crypto.randomUUID();
                  return {
                    done: {
                      text: t(blocked ? 'itemLager.done.released' : 'itemLager.done.blocked', { lot: number }),
                      ...(back
                        ? {
                            undo: (again) => change(again, status, blocked ? 'held' : 'open', backKey, true),
                          }
                        : {}),
                    },
                  };
                },
              })
              .then(() => home());
          }}
        >
          <Mark size={14} />
          {t(blocked ? 'itemLager.act.release' : 'itemLager.act.block')}
        </button>
      </Tooltip>
      <Refused error={write.error} />
    </>
  );
}

// --- Korrigieren ------------------------------------------------------------------------------------------------------

interface Reason {
  id: string;
  name: string;
  requiresNote: boolean;
  defaultForStocktake: boolean;
}

function CorrectForm({ bin, onClose }: FormProps) {
  const t = useT();
  const call = useCall();
  const { itemId, unit } = useLagerContext();
  const book = useBook(itemId, bin);
  const write = useWrite();
  const name = useNameOf('correct', bin);
  const why = useWhyNot(bin);
  const [reasons, setReasons] = useState<Reason[] | null>(null);
  /** The list of reasons did not come. Nothing was booked: that is not the booking's own refusal. */
  const [unread, setUnread] = useState<Err | null>(null);
  const [asked, setAsked] = useState(0);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [stock, setStock] = useState(String(bin.qty));
  const first = useFirstField();
  useEffect(() => {
    let live = true;
    void call('inventory_reason_list', { activeOnly: true }).then((res) => {
      if (!live) return;
      if (refused(res)) {
        setUnread(res);
        return;
      }
      const list = ((res.reasons as Reason[] | undefined) ?? []).map((r) => ({ id: r.id, name: r.name, requiresNote: r.requiresNote === true, defaultForStocktake: r.defaultForStocktake === true }));
      setUnread(null);
      setReasons(list);
      setReason((now) => (now !== '' ? now : ((list.find((r) => r.defaultForStocktake) ?? list[0])?.id ?? '')));
    });
    return () => {
      live = false;
    };
  }, [call, asked]);
  const n = parseStockQty(stock);
  const delta = n === null ? null : n - bin.qty;
  const wantsNote = reasons?.find((r) => r.id === reason)?.requiresNote === true;
  const good = delta !== null && delta !== 0 && reason !== '' && (!wantsNote || note.trim() !== '');
  // A note belongs to the reason that asks for it; one typed for another reason is not sent.
  const said = wantsNote ? { note: note.trim() } : {};
  if (reasons !== null && reasons.length === 0) return (
      <p className="lager-acts__quiet">
        {t('itemLager.correct.noReasons')} <Link to="/inventory-reason-codes">{t('itemLager.correct.reasons')}</Link>
      </p>
    );
  return (
    <form
      className="ip-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!good || delta === null) return;
        void write
          .run({
            name,
            why,
            act: ({ key, write: once, send }) => {
              const back = crypto.randomUUID();
              return book({ write: once, send }, {
                verb: 'inventory_adjust',
                // The person says how much there is, the verb books a difference: `useBook` holds it against what lies there now.
                input: { ...goodsOf(itemId, bin), locationId: bin.locationId, qtyDelta: delta, reasonCodeId: reason, ...said },
                key,
                say: (res) => {
                  const adjustmentId = (res.adjustment as { id?: string } | undefined)?.id;
                  return {
                    text: t('itemLager.done.corrected', { qty: qtyWith(delta, unit, true), place: bin.location }),
                    ...(adjustmentId === undefined
                      ? {}
                      : {
                          undo: async ({ send }) => {
                            const r = await send('inventory_adjust_reverse', { adjustmentId, reasonCodeId: reason, ...said, idempotencyKey: back });
                            return refused(r) ? r : null;
                          },
                        }),
                  };
                },
              });
            },
          })
          .then((ended) => {
            if (ended === 'done') onClose();
          });
      }}
    >
      <Field label={t('itemLager.field.newStock', { unit })} size="code" error={n === null && stock.trim() !== '' ? t('itemLager.errors.invalid_qty') : undefined}>
        <input ref={first} className="field t-num" inputMode="numeric" value={stock} onChange={(e) => setStock(e.target.value)} />
      </Field>
      {unread === null ? null : <ErrorBanner error={unread} context="read" onRetry={() => setAsked((n) => n + 1)} />}
      <Field label={t('itemLager.field.reason')} size="name">
        <Select value={reason} onChange={setReason} options={(reasons ?? []).map((r) => ({ value: r.id, label: r.name }))} disabled={reasons === null} />
      </Field>
      {wantsNote ? (
        <Field label={t('itemLager.field.note')} size="name">
          <input className="field" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
        </Field>
      ) : null}
      <span className="ip-form__delta t-num">{delta === null || delta === 0 ? '' : qtyWith(delta, unit, true)}</span>
      <FormButtons act={t('itemLager.act.book')} busy={write.busy} disabled={!good} onClose={onClose} />
      <Refused error={write.error} bin={bin} />
    </form>
  );
}

// --- Zählen -----------------------------------------------------------------------------------------------------------

interface CountLine {
  id: string;
  itemId: string;
  locationId: string;
  lotId: string | null;
  serialId: string | null;
  bookQty: number | null;
  countedQty: number | null;
  varianceQty: number | null;
  status: string;
}

/** The count session of one form. What it holds must be closed when nobody finishes it. */
interface Session {
  id: string | null;
  /** The session was asked for under this key and no answer came: asked again under it, the engine answers the same one. */
  nameless: string | null;
  /** What was counted when it was asked for. */
  asked: string;
  lines: CountLine[];
}

/**
 * A count of this item at this place, through a real count session, so it stands in «Inventur» like every other. The session
 * holds every lot that lies here, so every one of them is counted. A difference the settings want looked at stops once:
 * booked, counted and the difference stand there, and the button that books it is the person's approval.
 * Left before it is booked, the session is closed and that is said; once the booking has gone out it goes on.
 */
function CountForm({ bin, onClose }: FormProps) {
  const t = useT();
  const call = useCall();
  const { itemId, unit, bins } = useLagerContext();
  const { desk } = useItemRoom();
  const lookAgain = useLookAgain(itemId);
  const write = useWrite();
  const name = useNameOf('count', bin);
  const why = useWhyNot(bin);
  const here = useMemo(() => bins.filter((b) => b.locationId === bin.locationId && b.state !== 'inspection' && b.serialId === null).sort((a, b) => Number(b.key === bin.key) - Number(a.key === bin.key)), [bins, bin]);
  const [counted, setCounted] = useState<Record<string, string>>(() => Object.fromEntries(here.map((b) => [b.key, String(b.qty)])));
  const [review, setReview] = useState<readonly CountLine[] | null>(null);
  const values = here.map((b) => parseStockQty(counted[b.key] ?? ''));
  const good = values.every((v) => v !== null);
  const first = useFirstField();
  const nameOf = (lotId: string | null) => here.find((b) => b.lotId === lotId)?.number ?? bin.location;

  const { current: session } = useRef<Session>({ id: null, nameless: null, asked: '', lines: [] });
  const create = async (send: Write, idempotencyKey: string) => {
    const made = await send('inventory_stocktake_create', { type: 'cycle', locationIds: [bin.locationId], itemIds: [itemId], blindCount: false, idempotencyKey });
    session.nameless = lost(made) ? idempotencyKey : null;
    session.id = refused(made) ? null : String((made.session as { id?: string } | undefined)?.id ?? '');
    return made;
  };
  const booked = (): Say => {
    const diff = session.lines.reduce((sum, l) => sum + (l.varianceQty ?? 0), 0);
    return { text: diff === 0 ? t('itemLager.done.countedSame', { place: bin.location }) : t('itemLager.done.counted', { place: bin.location, qty: qtyWith(diff, unit, true) }) };
  };
  /** Closes the session nobody finishes. Answers what to say about it: nothing when there was none. */
  const close = async (send: Write): Promise<{ left: 'none' | 'closed' | 'booked' | 'open'; say: Say | null }> => {
    if (session.id === null && session.nameless !== null) await create(send, session.nameless);
    const open: Say = { text: `${name}: ${t('itemLager.count.leftOpen')}`, bad: true };
    if (session.nameless !== null) {
      session.nameless = null;
      return { left: 'open', say: open };
    }
    const { id } = session;
    if (id === null) return { left: 'none', say: null };
    session.id = null;
    const res = await send('inventory_stocktake_cancel', { sessionId: id, idempotencyKey: `${id}:cancel` });
    if (!refused(res)) return { left: 'closed', say: { text: `${name}: ${t('itemLager.count.notBooked')}` } };
    return res.error === 'already_committed' ? { left: 'booked', say: booked() } : { left: 'open', say: open };
  };
  /** The form was left while its act ran. */
  const gone = async (send: Write): Promise<End> => ({ done: (await close(send)).say });
  /** The act cannot go on: the session is closed, and the refusal stands unless closing it found something worse. */
  const stop = async (send: Write, refusal: Err): Promise<End> => {
    const { left, say } = await close(send);
    setReview(null);
    if (left === 'booked') return { done: say };
    if (left === 'open' && say !== null) desk.tell({ text: say.text, bad: true });
    return { refused: refusal };
  };
  // An act that runs when its form goes closes the session itself; what it leaves behind at its end is dropped then.
  const runs = useRef(false);
  /** Queued at the desk by whoever leaves a session behind. `quiet`: the person said so. */
  const drop = (quiet: boolean) => {
    if (session.id === null && session.nameless === null) return;
    runs.current = true;
    desk.queue({ name, why, act: async ({ send }) => {
      const { left, say } = await close(send);
      return { done: quiet && left === 'closed' ? null : say };
    } });
  };
  const there = useRef(true);
  const leave = useRef(drop);
  leave.current = drop;
  useEffect(() => {
    there.current = true;
    return () => {
      there.current = false;
      if (!runs.current) leave.current(false);
    };
  }, []);
  const run = async (act: Act['act']) => {
    if (runs.current) return;
    runs.current = true;
    const ended = await write.run({ name, why, act });
    runs.current = false;
    if (!there.current) drop(false);
    else if (ended === 'done') onClose();
  };

  const commit = async (send: Write): Promise<End> => {
    const sessionId = session.id;
    if (sessionId === null) return { refused: { ok: false, error: 'stocktake_not_open' } };
    const res = await send('inventory_stocktake_commit', { sessionId, idempotencyKey: `${sessionId}:commit` });
    if (refused(res) && res.error !== 'already_committed') {
      if (!lost(res)) return stop(send, res);
      // The answer is lost and the count may be booked all the same: the session itself says so.
      const now = await call('inventory_stocktake_get', { sessionId });
      if (refused(now)) {
        session.id = null;
        setReview(null);
        return { refused: { ok: false, error: 'count_open' } };
      }
      if ((now.session as { status?: string } | undefined)?.status !== 'committed') return stop(send, res);
    }
    session.id = null;
    return { done: booked() };
  };

  const start: Act['act'] = async ({ key, stands, send }) => {
    const asked = JSON.stringify([here.map((b) => b.key), values]);
    // Other numbers than the try whose answer never came: that session is closed first.
    if (session.nameless !== null && session.asked !== asked) {
      const { left, say } = await close(send);
      if (left === 'open' && say !== null) desk.tell({ text: say.text, bad: true });
    }
    session.asked = asked;
    session.lines = [];
    const made = await create(send, session.nameless ?? `${key}:create`);
    if (!stands() && (session.id !== null || session.nameless !== null)) return gone(send);
    if (refused(made)) return { refused: made };
    const lines = (made.lines as CountLine[] | undefined) ?? [];
    const answer = lines.map((l) => ({ line: l, at: here.findIndex((b) => b.lotId === (l.lotId ?? null)) }));
    // Goods that came to this place or left it since the page was read: no guess, the person looks again.
    if (lines.length === 0 || lines.length !== here.length || answer.some((a) => a.at === -1 || a.line.bookQty !== here[a.at]!.qty)) {
      const end = await stop(send, { ok: false, error: 'count_changed' });
      return 'refused' in end && (await lookAgain(bin)) === 'gone' ? { done: { text: t('itemLager.errors.gone', { place: bin.location }), bad: true } } : end;
    }
    const sent = await send('inventory_stocktake_count', {
      sessionId: session.id,
      lines: answer.map(({ line, at }) => ({ itemId: line.itemId, locationId: line.locationId, ...(line.lotId === null ? {} : { lotId: line.lotId }), countedQty: values[at] })),
      countedOn: bookToday(),
      idempotencyKey: `${session.id}:count`,
    });
    if (refused(sent)) return stop(send, sent);
    session.lines = (sent.updatedLines as CountLine[] | undefined) ?? [];
    if (!stands()) return gone(send);
    if (session.lines.some((l) => l.status === 'review_required')) {
      setReview(session.lines);
      return { stays: true };
    }
    return commit(send);
  };
  const approve: Act['act'] = async ({ stands, send }) => {
    const ok = await send('inventory_stocktake_approve_lines', { sessionId: session.id, lineIds: 'all_review_required', idempotencyKey: `${session.id}:approve` });
    if (refused(ok)) return { refused: ok };
    return stands() ? commit(send) : gone(send);
  };

  // The difference is what the person has to look at now; the button that books it is not pressed by the same Enter.
  const looked = useRef<HTMLDListElement>(null);
  useEffect(() => {
    if (review !== null) looked.current?.focus();
  }, [review]);

  // The refusal names the lot it is about.
  const about = write.error === null ? undefined : (here.find((b) => b.lotId === (write.error?.lotId ?? null)) ?? (here.length === 1 ? here[0] : undefined));
  if (review !== null) {
    return (
      <form
        className="ip-form ip-form--review"
        onSubmit={(e) => {
          e.preventDefault();
          void run(approve);
        }}
      >
        <dl ref={looked} tabIndex={-1} className="lager-diff">
          {review.map((l) => (
            <div key={l.id}>
              <dt>{nameOf(l.lotId ?? null)}</dt>
              <dd className="t-num">
                {t('itemLager.count.diff', {
                  book: qtyText(l.bookQty ?? 0),
                  counted: qtyWith(l.countedQty ?? 0, unit),
                  diff: qtyWith(l.varianceQty ?? 0, unit, true),
                })}
              </dd>
            </div>
          ))}
        </dl>
        <FormButtons
          act={t('itemLager.act.bookDifference')}
          busy={write.busy}
          onClose={() => {
            drop(true);
            onClose();
          }}
        />
        <Refused error={write.error} {...(about === undefined ? {} : { bin: about })} />
      </form>
    );
  }
  return (
    <form
      className="ip-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!good) return;
        void run(start);
      }}
    >
      {here.map((b, i) => (
        <Field
          key={b.key}
          label={here.length === 1 ? t('itemLager.field.counted', { unit }) : t('itemLager.field.countedLot', { lot: b.number ?? b.location, unit })}
          size="code"
          error={values[i] === null && (counted[b.key] ?? '').trim() !== '' ? t('itemLager.errors.invalid_qty') : undefined}
        >
          <input {...(i === 0 ? { ref: first } : {})} className="field t-num" inputMode="numeric" value={counted[b.key] ?? ''} onChange={(e) => setCounted((c) => ({ ...c, [b.key]: e.target.value }))} />
        </Field>
      ))}
      <FormButtons
        act={t('itemLager.act.count')}
        busy={write.busy}
        disabled={!good}
        onClose={() => {
          drop(true);
          onClose();
        }}
      />
      <Refused error={write.error} {...(about === undefined ? {} : { bin: about })} />
    </form>
  );
}

// --- Prüfen und einbuchen ----------------------------------------------------------------------------------------------

/** The goods of one receipt that wait for their check: accepting them puts them into the stock at the receipt's day. */
export function Accept({ bin }: { bin: Pick<Bin, 'receipt' | 'lotId' | 'locationId'> }) {
  const t = useT();
  const call = useCall();
  const { itemId, unit, canWrite } = useLagerContext();
  const home = useHome();
  const lookAgain = useLookAgain(itemId);
  const write = useWrite();
  const name = useNameOf('accept', { location: bin.receipt?.number ?? '', number: null });
  const why = useWhyNot();
  const receipt = bin.receipt;
  if (receipt === undefined) return null;
  if (!canWrite) return <Locked act={t('itemLager.act.accept')} />;
  return (
    <>
      <button
        type="button"
        className="btn btn--primary btn--sm"
        disabled={write.rests}
        onClick={() =>
          void write
            .run({
              name,
              why,
              // Asked again after a lost answer it is the same act.
              once: { scope: `accept ${receipt.id} ${bin.lotId} ${bin.locationId}`, question: 'accept' },
              act: async ({ key, send }) => {
                // How much waits there now, in the item's own unit: a receipt line can count in «Rolle».
                const waits = await lookAgain({ key: inspectionKey(bin.locationId, receipt.id, bin.lotId) });
                if (waits === null) return { refused: { ok: false, error: 'not_read' } };
                if (waits === 'gone') return { done: { text: t('itemLager.errors.inspection_gone'), bad: true } };
                const gr = await call('goods_receipt_get', { grId: receipt.id });
                if (refused(gr)) return { refused: gr };
                const lineIds = (((gr.goodsReceipt as { lines?: unknown } | undefined)?.lines as { id: string; itemId: string | null; lotId: string | null; locationId: string | null; inspectionStatus: string }[] | undefined) ?? [])
                  .filter((l) => l.itemId === itemId && l.inspectionStatus === 'pending' && l.lotId === bin.lotId && l.locationId === bin.locationId)
                  .map((l) => l.id);
                const res = await send('goods_receipt_accept_lines', { grId: receipt.id, lineIds, idempotencyKey: key });
                return refused(res) ? { refused: res } : { done: { text: t('itemLager.done.accepted', { qty: qtyWith(waits, unit), receipt: receipt.number }) } };
              },
            })
            .then(() => home())
        }
      >
        {t('itemLager.act.accept')}
      </button>
      <Refused error={write.error} />
    </>
  );
}
