/**
 * A42 section 19, the chooser of payouts on a bank line (owner's pick of 26.12.2026: «Payouts as rows»).
 *
 * A line that could be one of several equal payouts of one source asks a person. This shows the payouts the engine
 * offers the line (`settlement_payout_for_bank_line`) and takes the answer:
 *  - a payout: `settlement_payout_choice` answers the booking proposal for it, which becomes the line's draft. Nothing
 *    is written until the person books the line.
 *  - «Keine Auszahlung»: `answer_bank_line_payout` (one row, no entry); the line then books like any other line.
 *
 * Three layouts, the setting `bank.payout_chooser` (per person): `rows` (the pick and the default), `field` (one
 * field with a list) and `pairs` (every equal line with its payout, TILL's order filled in, one button for all).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import './PayoutChooser.css';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { Select } from '../../components/Select';
import { Tooltip } from '../../components/Tooltip';
import { SortDownGlyph, SortUpGlyph, WarnTriangleGlyph } from '../../components/icons';
import { formatDate, formatMoney, useT } from '../../i18n';
import type { BankInboxLine, DraftTarget } from './model';
import { absAmount, draftTargetOf, lineDate } from './model';

/** The line's day, '' when the bank stated none. */
const dayOf = (l: BankInboxLine): string => lineDate(l) ?? '';
import { plural } from './lookups';
import { nextSort, pairInOrder, payoutCandidatesOf, sortCandidates, type ChooserLayout, type ChooserSort, type ChooserSortKey, type PayoutCandidate } from './payoutChoice';

export interface PayoutChooserProps {
  workspaceId: string;
  line: BankInboxLine;
  layout: ChooserLayout;
  /** The payout the line's draft books (its `payoutEventId`), or null. */
  chosen: string | null;
  /** A person called the line no payout (`payoutAnswer: none`). */
  saidNone: boolean;
  /** The open lines of the same amount that ask too, this one among them (for «Alle Paare» and the words of the mark). */
  siblings: readonly BankInboxLine[];
  /** The line's own draft as the page holds it (undefined: none), and how to put one back: the way back of an act. */
  draft?: unknown;
  onRestore: (line: BankInboxLine, draft: unknown) => void;
  /** The payouts a person chose for OTHER open lines and did not book yet: not listed here (the picked page). */
  heldElsewhere?: readonly string[];
  canPost: boolean;
  busy: boolean;
  /** The chosen payout's booking becomes the line's draft. */
  /** `number`: the provider's number of the payout taken, for the closed row's words. */
  onTake: (line: BankInboxLine, target: DraftTarget, number: string) => void;
  /** The line's draft is emptied (the answer changed). */
  onClear: (line: BankInboxLine) => void;
  /** The inbox is read again: an answer was written. */
  onChanged: () => void;
  onSaid: (message: string, undo?: { label: string; run: () => void }) => void;
  onRefused: (line: BankInboxLine, body: unknown) => void;
  /** «Alle Paare»: book these lines with these drafts, one after the other; answers how many were booked. */
  onBookAll?: (pairs: readonly { line: BankInboxLine; target: DraftTarget }[]) => Promise<number>;
}

const NONE = '__none__';
type T = ReturnType<typeof useT>;

function apartWords(t: T, days: number): string {
  if (days === 0) return t('bankInbox.payoutChooser.apart.same');
  return plural(t, days > 0 ? 'bankInbox.payoutChooser.apart.before' : 'bankInbox.payoutChooser.apart.after', Math.abs(days));
}
const optionWords = (t: T, c: PayoutCandidate): string =>
  t('bankInbox.payoutChooser.option', { day: formatDate(c.day), number: c.number, sales: plural(t, 'bankInbox.payoutChooser.sales', c.sales) });

/** The payouts one line is offered, read when it shows and again whenever `nonce` moves. */
function useCandidates(workspaceId: string, bankTxnIds: readonly string[], nonce: number): Record<string, PayoutCandidate[]> | null {
  const client = useClient();
  const [found, setFound] = useState<Record<string, PayoutCandidate[]> | null>(null);
  const key = bankTxnIds.join('|');
  useEffect(() => {
    let live = true;
    void (async () => {
      const out: Record<string, PayoutCandidate[]> = {};
      for (const bankTxnId of key === '' ? [] : key.split('|')) {
        try {
          const res = await client.call('settlement_payout_for_bank_line', { workspaceId, bankTxnId });
          out[bankTxnId] = isErr(res.body) ? [] : payoutCandidatesOf(res.body).candidates;
        } catch {
          out[bankTxnId] = [];
        }
      }
      if (live) setFound(out);
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, key, nonce]);
  return found;
}

export function PayoutChooser(p: PayoutChooserProps) {
  const t = useT();
  const client = useClient();
  const { line, layout } = p;
  const [nonce, setNonce] = useState(0);
  const [sort, setSort] = useState<ChooserSort | null>({ key: 'day', dir: 1 });
  const [taken, setTaken] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  /** «Alle Paare»: the payout each line stands with (a payout's event id, `NONE`, or null: not chosen). */
  const [pairs, setPairs] = useState<Record<string, string | null> | null>(null);
  const asked = useMemo(() => (layout === 'pairs' ? p.siblings.map((l) => l.bankTxnId) : [line.bankTxnId]), [layout, p.siblings, line.bankTxnId]);
  const found = useCandidates(p.workspaceId, asked, nonce);
  const all = found?.[line.bankTxnId] ?? null;
  const held = p.heldElsewhere ?? [];
  const candidates = useMemo(() => (all === null ? null : layout === 'pairs' ? all : all.filter((c) => !held.includes(c.payoutEventId))), [all, held, layout]);
  const locked = !p.canPost || p.busy || working;

  const read = useCallback(
    async (target: BankInboxLine, c: PayoutCandidate): Promise<DraftTarget | null> => {
      const res = await client.call('settlement_payout_choice', { workspaceId: p.workspaceId, bankTxnId: target.bankTxnId, system: c.system, processor: c.processor, payoutEventId: c.payoutEventId });
      if (isErr(res.body)) {
        if ((res.body as { error?: string }).error === 'payout_not_this_line') {
          // Somebody booked it with another line meanwhile: say which, and read what is left.
          setTaken(c.number);
          setNonce((n) => n + 1);
        } else p.onRefused(target, res.body);
        return null;
      }
      return draftTargetOf(((res.body as { proposal?: { target?: unknown } }).proposal ?? {}).target);
    },
    [client, p],
  );

  const answer = useCallback(
    async (target: BankInboxLine, value: 'none' | 'ask'): Promise<boolean> => {
      const res = await client.call('answer_bank_line_payout', { workspaceId: p.workspaceId, bankTxnId: target.bankTxnId, answer: value, idempotencyKey: crypto.randomUUID() });
      if (isErr(res.body)) {
        p.onRefused(target, res.body);
        return false;
      }
      return true;
    },
    [client, p],
  );

  /** Where the line stands: it asks, a person said «Keine Auszahlung», or a payout is chosen. */
  type Stand = { kind: 'ask' } | { kind: 'none'; draft?: unknown } | { kind: 'payout'; c: PayoutCandidate };
  const standNow = (): Stand => {
    // With the booking the line carried (its other account, a rule): the way back brings that back too.
    if (p.saidNone) return { kind: 'none', draft: p.draft };
    const c = p.chosen === null ? undefined : all?.find((x) => x.payoutEventId === p.chosen);
    return c !== undefined ? { kind: 'payout', c } : { kind: 'ask' };
  };
  /** Brings the line to `to`, from a line that said «Keine Auszahlung» (`saidNone`) or not. Says nothing. */
  const put = async (to: Stand, saidNone: boolean): Promise<boolean> => {
    if (to.kind === 'none') {
      if (!saidNone && !(await answer(line, 'none'))) return false;
      if ('draft' in to) p.onRestore(line, to.draft);
      else p.onClear(line);
      p.onChanged();
      return true;
    }
    if (saidNone && !(await answer(line, 'ask'))) return false;
    if (to.kind === 'ask') p.onClear(line);
    else {
      const target = await read(line, to.c);
      if (target === null) {
        // Refused in the middle: the line says «Keine Auszahlung» again, as before the act.
        if (saidNone) {
          await answer(line, 'none');
          p.onChanged();
        }
        return false;
      }
      p.onTake(line, target, to.c.number);
    }
    if (saidNone) p.onChanged();
    return true;
  };
  /** One act of a person: the change, then its message whose «Rückgängig» returns to exactly the state before. */
  const act = async (to: Stand, message: string) => {
    if (locked) return;
    const before = standNow();
    setWorking(true);
    setTaken(null);
    try {
      if (!(await put(to, before.kind === 'none'))) return;
      p.onSaid(message, { label: t('bankInbox.ack.undoShort'), run: () => {
          // Under the same lock as an act, so no row is taken while the way back runs.
          setWorking(true);
          void put(before, to.kind === 'none').finally(() => setWorking(false));
        },
      });
    } finally {
      setWorking(false);
    }
  };
  const take = async (c: PayoutCandidate) => {
    // The payout the line already holds: nothing to do (the picked page).
    if (!p.saidNone && p.chosen === c.payoutEventId) return;
    await act({ kind: 'payout', c }, t('bankInbox.payoutChooser.tookPayout', { date: formatDate(dayOf(line)), number: c.number }));
  };
  const sayNone = async () => {
    if (p.saidNone) return;
    await act({ kind: 'none' }, t('bankInbox.payoutChooser.saidNone', { date: formatDate(dayOf(line)) }));
  };

  const choose = (value: string) => {
    if (value === NONE) void sayNone();
    else {
      const c = candidates?.find((x) => x.payoutEventId === value);
      if (c !== undefined) void take(c);
    }
  };

  if (candidates === null) return <div className="payout-chooser" data-payout-chooser={layout} aria-busy="true" />;

  const amount = formatMoney(absAmount(line), line.currency).replace(/^[A-Z]{3}\s*/, '');
  const why = `${plural(t, 'bankInbox.payoutChooser.why.payouts', (all ?? candidates).length, { amount })}, ${plural(t, 'bankInbox.payoutChooser.why.lines', p.siblings.length)}`;
  const undecided = p.chosen === null && !p.saidNone;
  const marks = (
    <>
      {undecided && layout !== 'pairs' && (
        <span className="payout-chooser__why" data-payout-why="">
          <WarnTriangleGlyph size={16} />
          <span>{why}</span>
        </span>
      )}
      {taken !== null && (
        <span className="payout-chooser__why" role="status" data-payout-taken="">
          <WarnTriangleGlyph size={16} />
          <span>{t('bankInbox.payoutChooser.taken', { number: taken })}</span>
        </span>
      )}
    </>
  );
  const optionsFor = (list: readonly PayoutCandidate[]) => [
    ...list.map((c) => ({ value: c.payoutEventId, label: optionWords(t, c), hint: apartWords(t, c.apartDays) })),
    { value: NONE, label: t('bankInbox.payoutChooser.none') },
  ];
  const lockTip = !p.canPost ? t('bankInbox.payoutChooser.readOnly') : null;

  if (layout === 'field') {
    const field = (
      <Select
        value={p.saidNone ? NONE : (p.chosen ?? '')}
        onChange={choose}
        options={optionsFor(candidates)}
        placeholder={t('bankInbox.payoutChooser.choose')}
        ariaLabel={t('bankInbox.payoutChooser.label')}
        disabled={locked}
        fitLongest
      />
    );
    return (
      <div className="payout-chooser payout-chooser--field" data-payout-chooser="field">
        <span className="payout-chooser__key">{t('bankInbox.payoutChooser.label')}</span>
        {lockTip !== null ? <Tooltip content={lockTip}><span>{field}</span></Tooltip> : field}
        {marks}
      </div>
    );
  }

  if (layout === 'pairs' && found !== null) {
    const open = [...p.siblings].sort((a, b) => (dayOf(a) < dayOf(b) ? -1 : dayOf(a) > dayOf(b) ? 1 : 0));
    const all = new Map<string, PayoutCandidate>();
    for (const l of open) for (const c of found[l.bankTxnId] ?? []) all.set(c.payoutEventId, c);
    const stand = pairs ?? pairInOrder(open.map((l) => ({ id: l.bankTxnId, day: dayOf(l) })), [...all.values()]);
    const used = new Set(Object.values(stand).filter((v): v is string => v !== null && v !== NONE));
    const left = [...all.values()].filter((c) => !used.has(c.payoutEventId));
    const ready = open.filter((l) => {
      const v = stand[l.bankTxnId];
      return v !== null && v !== undefined && v !== NONE;
    });
    const bookAll = async () => {
      if (locked || p.onBookAll === undefined || ready.length === 0) return;
      setWorking(true);
      setTaken(null);
      try {
        const sent: { line: BankInboxLine; target: DraftTarget }[] = [];
        for (const l of ready) {
          const c = all.get(stand[l.bankTxnId] as string);
          const target = c === undefined ? null : await read(l, c);
          if (target === null) return;
          sent.push({ line: l, target });
        }
        const done = await p.onBookAll(sent);
        if (done > 0) p.onSaid(plural(t, 'bankInbox.payoutChooser.pairs.booked', done, { amount: formatMoney(sent.slice(0, done).reduce((n, s) => n + absAmount(s.line), 0), line.currency) }));
        setPairs(null);
        setNonce((n) => n + 1);
      } finally {
        setWorking(false);
      }
    };
    return (
      <div className="payout-chooser payout-chooser--pairs" data-payout-chooser="pairs">
        {marks}
        <div className="payout-chooser__table payout-chooser__table--pairs" role="group" aria-label={t('bankInbox.payoutChooser.label')}>
          <div className="payout-chooser__head">
            <span>{t('bankInbox.payoutChooser.col.day')}</span>
            <span />
            <span>{t('bankInbox.payoutChooser.pairs.payout')}</span>
          </div>
          {open.map((l) => {
            const own = found[l.bankTxnId] ?? [];
            const value = stand[l.bankTxnId] ?? '';
            // A payout another line of this list stands with is not offered twice.
            const free = own.filter((c) => c.payoutEventId === value || !used.has(c.payoutEventId));
            return (
              <div className="payout-chooser__row" key={l.bankTxnId} data-pair-line={l.bankTxnId}>
                <span className="payout-chooser__w">{formatDate(dayOf(l))}</span>
                <span className="payout-chooser__w">{t('bankInbox.payoutChooser.pairs.line')}</span>
                <Select
                  value={value}
                  onChange={(v) => setPairs({ ...stand, [l.bankTxnId]: v })}
                  options={optionsFor(free)}
                  placeholder={t('bankInbox.payoutChooser.choose')}
                  ariaLabel={t('bankInbox.payoutChooser.pairs.payoutOf', { day: formatDate(dayOf(l)) })}
                  disabled={locked}
                  fitLongest
                />
              </div>
            );
          })}
        </div>
        <div className="payout-chooser--field">
          <span className="payout-chooser__key">{t('bankInbox.payoutChooser.pairs.left')}</span>
          <span data-pairs-left="">{left.length > 0 ? left.map((c) => optionWords(t, c)).join(', ') : t('bankInbox.payoutChooser.pairs.nothing')}</span>
        </div>
        <div>
          <button type="button" className="btn btn--primary btn--sm" disabled={locked || ready.length === 0} title={lockTip ?? undefined} onClick={() => void bookAll()}>
            {plural(t, 'bankInbox.payoutChooser.pairs.book', ready.length)}
          </button>
        </div>
      </div>
    );
  }

  const rows = sortCandidates(candidates, sort);
  const head = (key: ChooserSortKey, num = false) => {
    const label = t(`bankInbox.payoutChooser.col.${key === 'number' ? 'number' : key}`);
    return (
      <span className={num ? 'payout-chooser__n' : undefined} role="columnheader" aria-sort={sort?.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
        <button type="button" className="payout-chooser__sort" aria-label={t('bankInbox.payoutChooser.sort', { column: label })} onClick={() => setSort(nextSort(sort, key))}>
          {label}
          {sort?.key === key && (sort.dir === 1 ? <SortUpGlyph size={14} strokeWidth={2} /> : <SortDownGlyph size={14} strokeWidth={2} />)}
        </button>
      </span>
    );
  };
  const money = (minor: number) => formatMoney(minor, line.currency).replace(/^[A-Z]{3}\s*/, '');
  return (
    <div className="payout-chooser" data-payout-chooser="rows">
      {marks}
      <div className="payout-chooser__table" role="radiogroup" aria-label={t('bankInbox.payoutChooser.label')}>
        <div className="payout-chooser__head" role="row">
          <span />
          {head('day')}
          {head('number')}
          {head('sales', true)}
          {head('fees', true)}
          {head('refunds', true)}
          {head('apart')}
          <span />
        </div>
        {rows.map((c) => (
          <button
            type="button"
            key={c.payoutEventId}
            className="payout-chooser__row"
            role="radio"
            aria-checked={!p.saidNone && p.chosen === c.payoutEventId}
            data-payout={c.payoutEventId}
            disabled={locked}
            title={lockTip ?? undefined}
            onClick={() => void take(c)}
          >
            <span className="payout-chooser__radio" />
            <span className="payout-chooser__w">{formatDate(c.day)}</span>
            <span className="payout-chooser__w">{c.number}</span>
            <span className="payout-chooser__n">{c.sales}</span>
            <span className="payout-chooser__n">{money(c.feesMinor)}</span>
            <span className="payout-chooser__n">{c.refundsMinor !== 0 ? money(c.refundsMinor) : ''}</span>
            <span className="payout-chooser__w">{apartWords(t, c.apartDays)}</span>
            <span />
          </button>
        ))}
        <button type="button" className="payout-chooser__row" role="radio" aria-checked={p.saidNone} data-payout="none" disabled={locked} title={lockTip ?? undefined} onClick={() => void sayNone()}>
          <span className="payout-chooser__radio" />
          <span className="payout-chooser__w payout-chooser__rest">{t('bankInbox.payoutChooser.none')}</span>
        </button>
      </div>
    </div>
  );
}
