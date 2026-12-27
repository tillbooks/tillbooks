/**
 * The rows of the agent's rights (the owner's pick C of 24.12.2026), one component for the question before a restore and for the
 * Pendenz after it: the sign of the kind, the name, what it may do, and a switch. A click on the value changes it in place and
 * switches the right on; «Recht hinzufügen» gives one the backup did not have. Over twelve rights the kinds fold, each with a switch of its own.
 *
 * It decides nothing: the page says what is on, what is locked and what was refused, and hears every press.
 */
import { useId, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactElement, type ReactNode } from 'react';

import { NavIcon } from '../../app/nav-icons';
import { formatMoney, useI18n } from '../../i18n';
import type { Err } from '../../lib/client';
import { parseAmountMinor } from '../../lib/decimalInput';
import { useSettingsCatalog } from '../../lib/settings-index';
import { useWidth } from '../workspace/useWidth';
import { SettingSwitch } from '../../surfaces/Settings/SettingControl';
import { BankGlyph, CalendarGlyph, ChevronDownGlyph, ChevronRightGlyph, KIND_GLYPHS, PersonGlyph, ShieldGlyph, VOCABULARY, WarnTriangleGlyph } from '../icons';
import { OverflowMenu, type OverflowMenuItem } from '../OverflowMenu';
import { LockGlyph } from '../states/glyphs';
import { refusalText } from '../states';
import { Tooltip } from '../Tooltip';
import {
  choicesOf, countText, GROUP_FROM, isChanged, isOfferable, isTold, keyOf, nameOf, originalText, RIGHT_KINDS, sameRight, sameValue, startValue, valueOf, valueText,
  type Rhythm, type Right, type RightKind, type RightValue, type Row,
} from './model';
import './AgentRights.css';

const EditGlyph = VOCABULARY.edit.glyph;
const AddGlyph = VOCABULARY.add.glyph;
const SettingGlyph = KIND_GLYPHS.system;

const SIGN: Readonly<Record<RightKind, () => ReactElement>> = {
  autobook: () => <BankGlyph size={16} />,
  schedule: () => <CalendarGlyph size={16} />,
  series: () => <NavIcon name="recurring" size={16} />,
  dial: () => <ShieldGlyph size={16} />,
  setting: () => <SettingGlyph size={16} />,
  automation: () => <NavIcon name="automations" size={16} />,
  grounding: () => <PersonGlyph size={16} />,
};

export interface RightRowsProps {
  workspaceId: string | null;
  rows: readonly Row[];
  /** Before the restore a dial family has no switch. */
  mode: 'question' | 'list';
  /** The book's day, for a Dauerbuchung that starts. */
  today: string;
  onSwitch: (key: string, on: boolean) => void;
  onValue: (key: string, value: RightValue) => void;
  onKind: (kind: RightKind, on: boolean) => void;
  offers?: readonly Right[];
  /** How many more could be added than are offered. */
  more?: number;
  onAdd: (right: Right, value: RightValue | undefined) => void;
  busy?: ReadonlySet<string>;
  /** May the limit of a restored rule that is on be changed: taken back, opened again in the list and given with the new one? */
  relimit?: boolean;
  /** How many rights this person may not read, and who may. */
  hidden?: number;
  seers?: readonly string[];
  /** Who holds a right this person lacks. */
  holders?: (right: string) => readonly string[];
  /** Where a refused right can be put in order. */
  way?: (right: Right, refusal: Err) => { label: string; run: () => void } | undefined;
}

/** May a press on the kind's switch or on «n erlauben» switch it? */
export const isPlain = (row: Row): boolean => row.right.oneByOne !== true && row.right.missingRight === undefined && row.refusal === undefined;

export function RightRows({ workspaceId, rows, mode, today, onSwitch, onValue, onKind, offers = [], more = 0, onAdd, busy, relimit = false, hidden = 0, seers = [], holders, way }: RightRowsProps) {
  const { t, locale } = useI18n();
  const { catalog } = useSettingsCatalog(workspaceId);
  const [box, width] = useWidth();
  const phone = width > 0 && width < 560;
  const [folds, setFolds] = useState<ReadonlySet<RightKind>>(new Set());
  /** The row whose amount is being typed; a right being added is one while its amounts are missing. */
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<Right | null>(null);
  /** Was the pressed row being edited when the press began? Then the press ends the typing and is no second act. */
  const pressed = useRef<string | null>(null);
  const root = useRef<HTMLDivElement | null>(null);

  const setOpen = (kind: RightKind, open: boolean) =>
    setFolds((was) => {
      const next = new Set(was);
      if (open) next.add(kind);
      else next.delete(kind);
      return next;
    });
  /** The typing is over: a keyboard goes on from the value it changed. */
  const done = (key: string) => {
    setEditing(null);
    setDraft(null);
    window.setTimeout(() => {
      if (document.activeElement === document.body) root.current?.querySelector<HTMLElement>(`[data-right="${CSS.escape(key)}"] button`)?.focus();
    }, 0);
  };
  const add = (right: Right) => {
    setOpen(right.kind, true);
    const start = startValue(right, today);
    if (!start.asks) return onAdd(right, start.value);
    // A booking rule stands on with the limit it has earned, its amount open to be changed. The question only keeps it; the list gives it
    // once, when the amount is left: a rule whose right is taken back has to earn it anew, so it is never given first and changed after.
    if (right.kind === 'autobook' && start.value !== undefined && mode === 'question') {
      onAdd(right, start.value);
      return setEditing(keyOf(right));
    }
    setDraft(right);
    setEditing(keyOf(right));
  };

  const lockWords = (right: string): string => {
    const names = holders?.(right) ?? [];
    return [t('agentRights.lock', { right: t(`capability.${right}`) }), names.length === 0 ? '' : t(`agentRights.holds.${names.length === 1 ? 'one' : 'other'}`, { names: names.join(', ') })].filter((x) => x !== '').join(' ');
  };

  const renderRow = (row: Row, isDraft = false): ReactNode => {
    const { right } = row;
    const key = keyOf(right);
    const name = nameOf(t, right, locale);
    const value = valueOf(row);
    const never = mode === 'question' && right.kind === 'dial';
    const locked = right.missingRight !== undefined;
    const waits = busy?.has(key) === true;
    const closed = isTold(row);
    const draftRule = isDraft && right.kind === 'autobook';
    const switchable = !never && !locked && !waits && !closed;
    const text = valueText(t, row, value, locale, catalog);
    const choices = switchable ? choicesOf(row) : [];
    // A restored rule keeps its pencil while it books: the page takes the right back and gives it again with the new limit. An added one
    // would have to earn its right anew, so its limit stands once it is given.
    const typed = switchable && right.kind === 'autobook' && !(mode === 'list' && row.on && (row.added === true || !relimit));
    const under = row.added === true && (!isDraft || draftRule) ? t('agentRights.notInBackup') : isChanged(row) ? t('agentRights.inBackup', { value: originalText(t, row, locale, catalog) }) : null;
    const press = () => {
      const mine = pressed.current === key;
      pressed.current = null;
      if (!mine && switchable && !isDraft) onSwitch(key, !row.on);
    };
    // The switch of a rule being added: nothing was given yet, so off is simply not adding it.
    const drop = () => {
      pressed.current = null;
      done(key);
    };
    let told: ReactNode = text;
    if (editing === key && (typed || isDraft)) {
      told = (
        <Amounts
          right={right}
          value={value}
          today={today}
          onDone={(next) => {
            const given = next ?? (draftRule ? value : undefined);
            if (given !== undefined && isDraft) onAdd(right, given);
            else if (next !== undefined && !sameValue(next, value)) onValue(key, next);
            done(key);
          }}
        />
      );
    } else if (typed) {
      told = (
        <button type="button" className="ar-value" aria-label={t('agentRights.change', { name, value: text })} onClick={() => setEditing(key)}>
          <span className="t-num">{text}</span>
          <EditGlyph size={16} />
        </button>
      );
    } else if (choices.length > 0) {
      const words = (v: RightValue) => valueText(t, { right }, v, locale, catalog);
      told = (
        <OverflowMenu
          label={t('agentRights.change', { name, value: text })}
          className="ar-pick"
          plain
          triggerClassName="ar-value"
          triggerLabel={
            <>
              <span>{text}</span>
              <ChevronDownGlyph size={16} />
            </>
          }
          items={choices.map((v, i) => ({ key: String(i), label: words(v), checked: sameValue(v, value), onSelect: () => !sameValue(v, value) && onValue(key, v) }))}
        />
      );
    }
    const refusal = row.refusal;
    const wayOut = refusal === undefined ? undefined : way?.(right, refusal);
    return (
      <li
        key={key}
        className="ar-row"
        data-right={key}
        data-live={switchable && !isDraft ? '' : undefined}
        data-set={isChanged(row) ? '' : undefined}
        onMouseDown={() => {
          pressed.current = editing === key ? key : null;
        }}
        onClick={press}
      >
        <Kind kind={right.kind} />
        <span className="ar-name">
          <span>{name}</span>
          {mode === 'list' && right.oneByOne === true && <span className="ar-one">{t('agentRights.oneByOne')}</span>}
          {refusal !== undefined && !row.on && (
            <span className="ar-bad">
              <WarnTriangleGlyph size={16} />
              <span>
                {refusalText(t, refusal, { own: 'agentRights.refused' })}{' '}
                {wayOut !== undefined && (
                  <button type="button" className="ar-link" onClick={(e) => (e.stopPropagation(), wayOut.run())}>
                    {wayOut.label}
                  </button>
                )}
              </span>
            </span>
          )}
        </span>
        <span className="ar-what">
          {/* A press on the value is no press on the row. */}
          <span className="ar-hold" onClick={(e) => (typed || choices.length > 0 || isDraft) && e.stopPropagation()}>
            {told}
            {under !== null && <span className="ar-then t-num">{under}</span>}
          </span>
        </span>
        <span className="ar-ctl">
          {never ? (
            <span className="ar-never">{t('agentRights.never')}</span>
          ) : locked ? (
            <Lock words={lockWords(right.missingRight as string)} />
          ) : waits ? (
            <span role="img" className="ar-wait" aria-label={t('agentRights.busy')} />
          ) : closed ? null : (
            <span className="ar-hold" onMouseDown={(e) => draftRule && e.preventDefault()} onClick={(e) => e.stopPropagation()}>
              <SettingSwitch on={row.on} label={t('agentRights.allow', { name })} onToggle={draftRule ? drop : press} />
            </span>
          )}
        </span>
      </li>
    );
  };

  const offered = offers.filter((o) => isOfferable(o) && !rows.some((r) => sameRight(r.right, o)));
  const byKind = <X extends { kind: RightKind }>(list: readonly X[]): X[] => RIGHT_KINDS.flatMap((k) => list.filter((x) => x.kind === k));
  const menu: OverflowMenuItem[] = byKind(offered).map((o) => {
    const Sign = SIGN[o.kind];
    return {
      key: keyOf(o),
      label: nameOf(t, o, locale),
      detail: valueText(t, { right: o }, startValue(o, today).value, locale, catalog),
      glyph: <Sign />,
      onSelect: () => add(o),
    };
  });
  if (more > 0) menu.push({ key: 'more', label: countText(t, 'agentRights.moreOffers', more), disabled: true, onSelect: () => undefined });

  const drafted: Row | null = draft === null || rows.some((r) => keyOf(r.right) === keyOf(draft)) ? null : { right: draft, on: draft.kind === 'autobook', added: true, ...withValue(startValue(draft, today).value) };
  const grouped = rows.length >= GROUP_FROM;

  return (
    <div className="ar" data-phone={phone ? '' : undefined} ref={(el) => (box(el), void (root.current = el))}>
      {!grouped && (
        <div className="ar-row ar-heads" aria-hidden="true">
          <span />
          <span>{t('agentRights.right')}</span>
          <span>{t('agentRights.may')}</span>
          <span />
        </div>
      )}
      {grouped ? (
        RIGHT_KINDS.map((kind) => {
          const own = rows.filter((r) => r.right.kind === kind);
          const extra = drafted?.right.kind === kind ? drafted : null;
          if (own.length === 0 && extra === null) return null;
          return (
            <Group key={kind} kind={kind} rows={own} mode={mode} open={folds.has(kind)} onOpen={(open) => setOpen(kind, open)} onSwitch={(on) => onKind(kind, on)} lock={(right) => <Lock words={lockWords(right)} />}>
              {own.map((r) => renderRow(r))}
              {extra !== null && renderRow(extra, true)}
            </Group>
          );
        })
      ) : (
        <ul className="ar-list" aria-label={t('agentRights.title')}>
          {rows.map((r) => renderRow(r))}
          {drafted !== null && renderRow(drafted, true)}
        </ul>
      )}
      {hidden > 0 && (
        <p className="ar-row ar-hidden">
          <span className="ar-kind">
            <LockGlyph size={16} />
          </span>
          <span className="ar-name">{countText(t, 'agentRights.hidden', hidden)}</span>
          <span className="ar-what">{seers.length === 0 ? '' : t(`agentRights.sees.${seers.length === 1 ? 'one' : 'other'}.${hidden === 1 ? 'it' : 'them'}`, { names: seers.join(', ') })}</span>
        </p>
      )}
      {menu.length > 0 && (
        <div className="ar-add">
          <OverflowMenu
            label={t('agentRights.add')}
            below
            plain
            triggerClassName="btn btn--secondary"
            triggerLabel={
              <>
                <AddGlyph size={16} />
                {t('agentRights.add')}
              </>
            }
            items={menu}
          />
        </div>
      )}
    </div>
  );
}

const withValue = (value: RightValue | undefined): { value?: RightValue } => (value === undefined ? {} : { value });

/** The sign of the kind; its word on hover and for a screen reader. */
function Kind({ kind }: { kind: RightKind }) {
  const { t } = useI18n();
  const Sign = SIGN[kind];
  const word = t(`agentRights.kind.${kind}.one`);
  return (
    <span className="ar-kind">
      <Tooltip content={word} align="start">
        <span role="img" aria-label={word}>
          <Sign />
        </span>
      </Tooltip>
    </span>
  );
}

/** What this person lacks, on the lock where the switch would be. */
function Lock({ words }: { words: string }) {
  return (
    <Tooltip content={words}>
      <span role="img" className="ar-lock" tabIndex={0} aria-label={words}>
        <LockGlyph size={16} />
      </span>
    </Tooltip>
  );
}

function Group({ kind, rows, mode, open, onOpen, onSwitch, lock, children }: { kind: RightKind; rows: readonly Row[]; mode: 'question' | 'list'; open: boolean; onOpen: (open: boolean) => void; onSwitch: (on: boolean) => void; lock: (right: string) => ReactNode; children: ReactNode }) {
  const { t } = useI18n();
  const id = useId();
  const never = mode === 'question' && kind === 'dial';
  const plain = never ? [] : rows.filter((r) => r.on || isPlain(r));
  const on = rows.filter((r) => r.on).length;
  const counted = rows.filter((r) => !isTold(r)).length;
  const all = plain.length > 0 && plain.every((r) => r.on);
  const missing = rows.find((r) => r.right.missingRight !== undefined)?.right.missingRight;
  const name = t(`agentRights.kind.${kind}.other`);
  return (
    <section className="ar-group" aria-labelledby={id}>
      <div className="ar-group-head">
        <button type="button" className="ar-fold" aria-expanded={open} onClick={() => onOpen(!open)}>
          {open ? <ChevronDownGlyph size={16} /> : <ChevronRightGlyph size={16} />}
          <span id={id}>{name}</span>
          <span className="ar-count t-num">{on > 0 ? t('agentRights.someOff', { off: counted - on, all: counted }) : counted}</span>
        </button>
        {plain.length > 0 ? (
          <SettingSwitch on={all && plain.length === counted ? true : on > 0 ? 'mixed' : false} label={t('agentRights.allowKind', { name, count: plain.length })} onToggle={() => onSwitch(!all)} />
        ) : never ? (
          <span className="ar-never">{t('agentRights.never')}</span>
        ) : missing !== undefined ? (
          lock(missing)
        ) : null}
      </div>
      {open && (
        <ul className="ar-list" aria-labelledby={id}>
          {children}
        </ul>
      )}
    </section>
  );
}

/**
 * The amounts of a right, typed in its row: the ceiling of a booking rule, or what a Dauerbuchung asks for. Enter and leaving the field
 * take them, Escape does not. Nothing but whole Rappen above zero leaves this field.
 */
function Amounts({ right, value, today, onDone }: { right: Right; value: RightValue | undefined; today: string; onDone: (value: RightValue | undefined) => void }) {
  const { t, locale } = useI18n();
  const legs = right.kind === 'schedule' ? (right.asks ?? []) : [{ leg: 0, label: '', amountMinor: value as number | undefined }];
  const [typed, setTyped] = useState<readonly string[]>(() => legs.map((l) => (l.amountMinor === undefined ? '' : formatMoney(l.amountMinor, 'CHF').replace(/^\D+/, ''))));
  const [wrong, setWrong] = useState(false);
  const over = useRef(false);
  const currency = right.ceiling?.currency ?? 'CHF';
  const finish = (next: RightValue | undefined) => {
    if (over.current) return;
    over.current = true;
    onDone(next);
  };
  const read = (): RightValue | undefined => {
    const amounts = typed.map(parseAmountMinor);
    if (!amounts.every((a): a is number => a !== null && Number.isSafeInteger(a) && a > 0)) return undefined;
    if (right.kind !== 'schedule') return amounts[0];
    return { ...(value as Rhythm | undefined ?? (startValue(right, today).value as Rhythm)), asks: Object.fromEntries(legs.map((l, i) => [String(l.leg), amounts[i] as number])) };
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      // Only the typing ends, not the question around it.
      e.preventDefault();
      e.stopPropagation();
      finish(undefined);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const next = read();
      if (next === undefined) setWrong(true);
      else finish(next);
    }
  };
  const onBlur = (e: FocusEvent<HTMLSpanElement>) => {
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    // The window lost the focus, not the field: the person comes back to a half-typed amount.
    if (document.activeElement instanceof Node && e.currentTarget.contains(document.activeElement)) return;
    finish(read());
  };
  return (
    <span className="ar-amounts" onKeyDown={onKeyDown} onBlur={onBlur}>
      {legs.map((l, i) => {
        // A leg that only repeats the Vorlage's name says nothing about its amount: the row's name stands beside it already.
        const own = l.label.trim();
        const label = right.kind !== 'schedule' ? t('agentRights.upTo') : own === '' || own === nameOf(t, right, locale) ? t('agentRights.amount') : own;
        return (
          <label key={l.leg} className="ar-amount">
            <span className="ar-amount-what">{label}</span>
            <span aria-hidden="true">{currency}</span>
            <input
              className="field t-num"
              type="text"
              inputMode="decimal"
              autoFocus={i === 0}
              aria-label={t('agentRights.inCurrency', { what: label, currency })}
              aria-invalid={(wrong && !((parseAmountMinor(typed[i] ?? '') ?? 0) > 0)) || undefined}
              value={typed[i] ?? ''}
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => {
                const text = e.target.value;
                setTyped((was) => was.map((x, n) => (n === i ? text : x)));
              }}
            />
          </label>
        );
      })}
    </span>
  );
}
