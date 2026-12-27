/**
 * One reminder of a PROPOSED run changed where it stands (US-A15.33; the owner's pick «In der Tabelle», 25.12.2026, story
 * O7 of `docs/ux/offene-posten-3-frame.md`): the fee on the value itself, the text of its own in the letter and
 * «Auslassen» behind the three dots of the row.
 *
 * Every figure shown afterwards is the engine's: the run is read again after each change. A refusal stands in the list
 * in words and nothing is shown as changed. The message takes a change back with the verb that made it.
 */
import { useCallback, useId, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';

import { formatMoney, useI18n } from '../../i18n';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { documentHref } from '../../lib/addresses';
import { ChoiceAmount } from '../../components/ChoiceAmount';
import { useStoredOnLeave } from '../../components/choiceLeave';
import { ChoiceCard, ChoiceCell, type Choice } from '../../components/ChoiceCell';
import { FileGlyph, InvoiceGlyph, UndoGlyph } from '../../components/icons';
import { SkipGlyph } from '../../components/icons/marks';
import { useBackHere } from '../../components/SurfaceHeader';
import { OverflowMenu } from '../../components/OverflowMenu';
import { SignedAmount } from '../../components/SignedAmount';
import { Tooltip } from '../../components/Tooltip';
import type { ToastState } from '../Agent/DecisionToast';
import type { DunningItemView, DunningLevelConfig, DunningRunView } from './model';

/** A row of the review: a reminder of the run, or an invoice a person took out of it. */
export type ReviewRow = DunningItemView & { out?: true; /** Taken out before the book kept what its line said: its figures stay blank. */ bare?: true };

const KNOWN = new Set([
  'level_already_issued',
  'level_skip_not_allowed',
  'level_too_soon',
  'fee_needs_base_currency',
  'needs_fee_income_account',
  'text_not_printable',
  'not_to_be_reminded_any_more',
  'invalid_transition',
]);

const TEXT_MAX = 600;
const amountText = (minor: number): string => `${String(Math.floor(minor / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, "'")}.${String(minor % 100).padStart(2, '0')}`;

type Answer = { ok: true } | { ok: false; error: Err };

export interface RunChanges {
  /** The reminders, and what was taken out in the place it had. */
  rows: ReviewRow[];
  /** The fee of a row: the value itself opens its list. Null where nothing can be changed: plain figures. */
  fee: (item: ReviewRow) => ReactNode | null;
  /** Whether any letter of the run has a text of its own; the column «Text» shows only then. */
  hasText: boolean;
  hasOwn: (item: ReviewRow) => boolean;
  text: (item: ReviewRow) => ReactNode;
  /** The three dots of a row, or null when the person may change nothing. */
  menu: ((item: ReviewRow) => ReactNode) | null;
}

/** `say` is the page's message: the page reads the run again after a change, and the message with its way back outlives that. */
export function useRunChanges({ workspaceId, run, levels, enabled, onChanged, say, done }: { workspaceId: string; run: DunningRunView; levels: readonly DunningLevelConfig[]; enabled: boolean; onChanged: () => void; say: (toast: Omit<ToastState, 'id'>) => void; /** The message goes: a change taken back leaves the old value and nothing to say. */ done: () => void }): RunChanges {
  const { t } = useI18n();
  const client = useClient();
  const navigate = useNavigate();
  const back = useBackHere(t('dunning.title'));
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  /** The refusal of the last change, with the row it belongs to. */
  const [refusal, setRefusal] = useState<{ at: string; words: string } | null>(null);
  /** The row whose letter text stands open. */
  const [writing, setWriting] = useState<string | null>(null);
  /** A text that was refused: the sheet comes back with it, so nothing typed is lost. */
  const refusedText = useRef<{ at: string; typed: string } | null>(null);
  const anchors = useRef(new Map<string, HTMLSpanElement>());
  const textId = useId();

  const send = useCallback(
    async (verb: 'dunning_run_edit' | 'dunning_run_exclude', input: Record<string, unknown>): Promise<Answer> => {
      const { body } = await client.call(verb, { workspaceId, runId: run.runId, ...input, idempotencyKey: crypto.randomUUID() });
      return isErr(body) ? { ok: false, error: body } : { ok: true };
    },
    [client, workspaceId, run.runId],
  );
  const words = useCallback(
    (error: Err): string =>
      error.error === 'permission_denied'
        ? t('dunning.change.refused.permission_denied')
        : KNOWN.has(error.error)
          ? t(`dunning.change.refused.${error.error}`, { characters: Array.isArray((error as { characters?: unknown }).characters) ? (error as unknown as { characters: string[] }).characters.join(' ') : '' })
          : t(error.error === 'transport_error' ? 'dunning.change.refused.lost' : 'dunning.change.refused.other'),
    [t],
  );

  /** One change at a time: send it, say it with its way back, read the run again. */
  const change = async (at: string, act: () => Promise<Answer>, said: string, back: () => Promise<Answer>, close?: () => void, most?: { amount: string; mark: () => void }) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setRefusal(null);
    const answer = await act();
    running.current = false;
    setBusy(false);
    // More than the level's fee: the page's own line, and the list stays open on what was typed.
    if (!answer.ok && answer.error.error === 'fee_above_level' && most !== undefined) {
      most.mark();
      return say({ tone: 'warn', message: t('dunning.change.fee.most', { amount: most.amount }) });
    }
    if (!answer.ok) {
      setRefusal({ at, words: words(answer.error) });
      if (at === refusedText.current?.at) setWriting(at.slice('text:'.length));
      return;
    }
    refusedText.current = null;
    close?.();
    let undoing = false;
    const undo = async () => {
      if (undoing) return;
      undoing = true;
      const undone = await back();
      if (undone.ok) done();
      else say({ tone: 'warn', message: words(undone.error) });
      onChanged();
    };
    say({ tone: 'success', message: said, undo: { label: t('dunning.change.undo'), run: () => void undo() } });
    onChanged();
  };

  const numberOf = (item: { number: string | null }) => item.number ?? t('dunning.unnumbered');
  const nameOf = (item: { debtorName: string | null }) => item.debtorName ?? t('dunning.unknownDebtor');
  const textOf = (debtorId: string): string => run.debtors.find((d) => d.debtorId === debtorId)?.letterText ?? '';

  const listed: ReviewRow[] = [
    ...run.items,
    ...(run.status !== 'proposed'
      ? []
      : run.takenOut.map((o): ReviewRow => ({
          out: true, ...(o.currency === null || o.overdueMinor === null ? { bare: true as const } : {}), documentId: o.documentId, debtorId: o.debtorId ?? '', debtorName: o.debtorName, number: o.number, level: 0,
          currency: o.currency ?? '', overdueMinor: o.overdueMinor ?? 0, feeMinor: 0, demandedFeeMinor: 0,
          feeBooked: false, interestMinor: null, daysOverdue: o.daysOverdue ?? 0, dueDate: o.dueDate, sentAt: null, sendError: null, changeSinceIssue: null,
        }))),
  ];
  // A line left out keeps its place: the run's own order (customer, due day, number) over all of them.
  const before = (a: string | null, b: string | null): number => (a === b ? 0 : (a ?? '') < (b ?? '') ? -1 : 1);
  const rows = run.takenOut.length === 0 || run.status !== 'proposed' ? listed : [...listed].sort((a, b) => before(a.debtorId, b.debtorId) || before(a.dueDate ?? '~', b.dueDate ?? '~') || before(a.number, b.number));

  const fee = (item: ReviewRow): ReactNode | null => {
    const usual = levels.find((l) => l.level === item.level)?.feeMinor ?? 0;
    // A level that books no fee has none to waive or to change: the engine would refuse every figure.
    if (!enabled || item.out === true || usual <= 0) return null;
    const at = `fee:${item.documentId}`;
    const was = item.feeMinor;
    const set = (minor: number, close: () => void, mark: () => void) => {
      if (minor === was) return close();
      void change(at, () => send('dunning_run_edit', { documentId: item.documentId, feeMinor: minor }), minor === 0 ? t('dunning.change.fee.noneStored') : t('dunning.change.fee.stored', { amount: formatMoney(minor, item.currency) }), () => send('dunning_run_edit', { documentId: item.documentId, feeMinor: was }), close, { amount: formatMoney(usual, item.currency), mark });
    };
    return <FeeCell item={item} usual={usual} label={t('dunning.change.fee.label', { invoice: numberOf(item) })} busy={busy} refusal={refusal?.at === at ? refusal.words : null} onForget={() => setRefusal(null)} onSet={set} onBad={(typed) => say({ tone: 'warn', message: t('dunning.change.fee.noAmount', { typed }) })} />;
  };

  const storeText = (item: ReviewRow, typed: string, close: () => void) => {
    const was = textOf(item.debtorId);
    const next = typed.trim();
    if (next === was.trim()) return close();
    refusedText.current = { at: `text:${item.documentId}`, typed };
    void change(`text:${item.documentId}`, () => send('dunning_run_edit', { debtorId: item.debtorId, letterText: next }), t(next === '' ? 'dunning.change.text.removed' : 'dunning.change.text.stored'), () => send('dunning_run_edit', { debtorId: item.debtorId, letterText: was }), close);
  };

  const text = (item: ReviewRow): ReactNode => {
    const own = item.out === true ? '' : textOf(item.debtorId);
    if (own === '') return '';
    if (!enabled) return <Tooltip content={own} placement="bottom" align="start"><span tabIndex={0}>{t('dunning.change.text.own')}</span></Tooltip>;
    return (
      <Tooltip content={own} placement="bottom" align="start" suppressed={writing === item.documentId}>
        <button type="button" className="choice-cell" aria-haspopup="dialog" aria-expanded={writing === item.documentId} aria-label={t('dunning.change.text.label', { debtor: nameOf(item) })} onClick={() => { setRefusal(null); setWriting(item.documentId); }}>
          {t('dunning.change.text.own')}
        </button>
      </Tooltip>
    );
  };

  const menu = !enabled
    ? null
    : (item: ReviewRow): ReactNode => {
        const invoice = numberOf(item);
        const out = item.out === true;
        const at = `text:${item.documentId}`;
        return (
          <span ref={(node) => { if (node === null) anchors.current.delete(item.documentId); else anchors.current.set(item.documentId, node); }} className="dunning-change-menu">
            <OverflowMenu
              label={t('dunning.change.more', { invoice })}
              dense
              align="start"
              disabled={busy}
              items={[
                ...(out
                  ? [{ key: 'back', label: t('dunning.change.out.back'), glyph: <UndoGlyph size={16} />, onSelect: () => void change(`out:${item.documentId}`, () => send('dunning_run_exclude', { documentId: item.documentId, putBack: true }), t('dunning.change.out.backStored'), () => send('dunning_run_exclude', { documentId: item.documentId })) }]
                  : [
                      // The two sheets as the picked page draws them: lined for the text, folded for the invoice.
                      { key: 'text', label: t('dunning.change.text.act'), glyph: <InvoiceGlyph size={16} />, onSelect: () => { setRefusal(null); setWriting(item.documentId); } },
                      { key: 'out', label: t('dunning.change.out.act'), glyph: <SkipGlyph size={16} />, onSelect: () => void change(`out:${item.documentId}`, () => send('dunning_run_exclude', { documentId: item.documentId }), t('dunning.change.out.stored'), () => send('dunning_run_exclude', { documentId: item.documentId, putBack: true })) },
                    ]),
                { key: 'open', label: t('dunning.change.openInvoice'), glyph: <FileGlyph size={16} />, onSelect: () => navigate(documentHref(item.documentId), { state: back }) },
              ]}
            />
            {refusal?.at === `out:${item.documentId}` && <span className="dunning-change-refusal" role="alert">{refusal.words}</span>}
            {!out && (
              <ChoiceCard
                open={writing === item.documentId}
                anchorRef={{ current: anchors.current.get(item.documentId) ?? null }}
                label={t('dunning.change.text.label', { debtor: nameOf(item) })}
                choices={[]}
                busy={busy}
                refusal={refusal?.at === at ? refusal.words : null}
                typed={() => <LetterText key={item.documentId} id={`${textId}-${item.documentId}`} label={t('dunning.change.text.act')} placeholder={t('dunning.change.text.level')} start={refusal?.at === at && refusedText.current?.at === at ? refusedText.current.typed : textOf(item.debtorId)} disabled={busy} onStore={(typed) => storeText(item, typed, () => setWriting(null))} />}
                onClose={() => setWriting(null)}
              />
            )}
          </span>
        );
      };

  return { rows, fee, hasText: run.debtors.some((d) => (d.letterText ?? '') !== ''), hasOwn: (item) => textOf(item.debtorId) !== '', text, menu };
}

/** «Gebühr»: the usual fee of the level, none, or another amount typed. */
function FeeCell({ item, usual, label, busy, refusal, onForget, onSet, onBad }: { item: DunningItemView; usual: number; label: string; busy: boolean; refusal: string | null; onForget: () => void; onSet: (minor: number, close: () => void, mark: () => void) => void; onBad: (typed: string) => void }) {
  const { t } = useI18n();
  const open = useState(false);
  // More than the level's fee: the field says so with its edge until something else is typed.
  const [over, setOver] = useState(false);
  const close = () => open[1](false);
  const set = (minor: number) => onSet(minor, close, () => setOver(true));
  const own = item.feeMinor !== usual && item.feeMinor !== 0;
  const choices: Choice[] = [
    { key: 'usual', label: t('dunning.change.fee.usual'), end: amountText(usual), checked: item.feeMinor === usual, onPick: () => set(usual) },
    { key: 'none', label: t('dunning.change.fee.none'), checked: item.feeMinor === 0, onPick: () => set(0) },
  ];
  return (
    <ChoiceCell
      label={label}
      value={<SignedAmount minor={item.feeMinor} currency={item.currency} plus={false} spaced />}
      tip={item.feeMinor === usual ? '' : t('dunning.change.fee.usualHint', { amount: amountText(usual) })}
      numeric
      choices={choices}
      openState={open}
      onOpenChange={() => { onForget(); setOver(false); }}
      busy={busy}
      refusal={refusal}
      typed={() => <ChoiceAmount label={t('dunning.change.fee.other')} currency={item.currency} start={own ? item.feeMinor : null} disabled={busy} refused={over} onEdit={() => setOver(false)} onBad={onBad} onStore={(minor) => set(minor)} />}
    />
  );
}

/** The text of its own in one customer's letter: stored when the sheet is left or with Ctrl+Enter, Escape puts back what stood there. */
function LetterText({ id, label, placeholder, start, disabled, onStore }: { id: string; label: string; placeholder: string; start: string; disabled: boolean; onStore: (typed: string) => void }) {
  const [typed, setTyped] = useState(start);
  const settled = useStoredOnLeave(() => onStore(typed));
  return (
    <>
      <label className="visually-hidden" htmlFor={id}>{label}</label>
      <textarea
        id={id}
        className="field dunning-change-text"
        data-begin
        rows={4}
        placeholder={placeholder}
        maxLength={TEXT_MAX}
        disabled={disabled}
        value={typed}
        onChange={(event) => { settled.current = false; setTyped(event.target.value); }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); settled.current = true; onStore(typed); }
        }}
      />
    </>
  );
}
