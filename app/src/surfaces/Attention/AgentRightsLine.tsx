/**
 * The Pendenz of the agent's rights after a restore (the owner's pick C of 24.12.2026): one line that opens in place on the rows of
 * the question, each with its switch. A right counts at the press; nothing is saved. Whoever presses by mistake takes it back at the
 * same place. The line stays until the page is left, also when everything on it is decided.
 */
import { useEffect, useId, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useNavigate } from 'react-router-dom';

import { countText, isPlain, isTold, keyOf, nameOf, RightRows, type Right } from '../../components/AgentRights';
import { CopyButton } from '../../components/CopyButton';
import { ChevronDownGlyph, VOCABULARY, WarnTriangleGlyph } from '../../components/icons';
import { refusalText } from '../../components/states';
import { useUndoToast } from '../../components/UndoToast';
import { useWidth } from '../../components/workspace/useWidth';
import { formatDate, useI18n } from '../../i18n';
import type { Err } from '../../lib/client';
import { useSettingsCatalog } from '../../lib/settings-index';
import { announceAttentionChanged } from './attentionSummary';
import { useAgentRights, type HeldRight } from './useAgentRights';

const AgentGlyph = VOCABULARY.agent.glyph;
const DoneGlyph = VOCABULARY.done.glyph;

export const AGENT_RIGHTS_QUEUE = 'restored_agent_powers';

/** The page where a refused right is put in order; a setting has its own row there. */
const WAY: Readonly<Record<Exclude<Right['kind'], 'setting' | 'dial'>, string>> = {
  autobook: '/bank?rules=open',
  schedule: '/bank?rules=open',
  series: '/recurring',
  automation: '/automations',
  grounding: '/contacts',
};

export interface AgentRightsLineProps {
  workspaceId: string;
  /** How many the feed counts, until the list is read. */
  count: number;
  since: string;
  /** The book's day. */
  today: string;
  /** It was asked for by name: it arrives open and in view. */
  arrives: boolean;
  focusRef?: (el: HTMLButtonElement | null) => void;
  tabIndex?: number;
  onFocus?: () => void;
  /** Everything was left off: the line goes, and comes back when that is taken back. */
  onHide: (hidden: boolean) => void;
}

/** The line. After a doubt about what was stored it is mounted anew, so nothing it believed before is shown or taken back. */
export function AgentRightsLine(props: AgentRightsLineProps) {
  const [round, setRound] = useState(0);
  const [open, setOpen] = useState(props.arrives);
  return <Line key={round} {...props} open={open} setOpen={setOpen} afresh={round > 0} onDoubt={() => setRound((n) => n + 1)} />;
}

interface LineProps extends AgentRightsLineProps {
  open: boolean;
  setOpen: Dispatch<SetStateAction<boolean>>;
  afresh: boolean;
  onDoubt: () => void;
}

function Line({ workspaceId, count, since, today, arrives, focusRef, tabIndex, onFocus, onHide, open, setOpen, afresh, onDoubt }: LineProps) {
  const { t, locale } = useI18n();
  const navigate = useNavigate();
  const id = useId();
  const [box, width] = useWidth();
  const phone = width > 0 && width < 560;
  const { say, refuse, toast } = useUndoToast();
  const rights = useAgentRights(workspaceId, open, afresh, onDoubt);
  const { catalog } = useSettingsCatalog(open ? workspaceId : null);
  const { rows, hidden, loaded, gone, unsure } = rights;
  const root = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!arrives || afresh) return;
    setOpen(true);
    root.current?.scrollIntoView?.({ block: 'start' });
  }, [arrives, afresh, setOpen]);
  // The button that was pressed went with the old line.
  useEffect(() => {
    if (afresh && (document.activeElement === null || document.activeElement === document.body)) root.current?.querySelector('button')?.focus();
  }, [afresh]);
  const hide = useRef(onHide);
  hide.current = onHide;
  useEffect(() => hide.current(gone), [gone]);

  const ready = loaded.state === 'ready';
  useEffect(() => {
    if (!afresh || !ready) return;
    refuse(t('errors.read_again'));
    announceAttentionChanged();
  }, [afresh, ready, refuse, t]);
  // A right decided elsewhere is told, not counted: this page does not know which way it went.
  const off = rows.filter((r) => !r.on && !isTold(r));
  const total = ready ? off.length + hidden : count;
  const plain = off.filter((r) => isPlain(r) && !rights.busy.has(keyOf(r.right)));
  // A right somebody else has to give stays in the list for them.
  const mine = off.filter((r) => r.right.missingRight === undefined);
  const words = (error: Parameters<typeof refusalText>[1]) => refusalText(t, error, { own: 'agentRights.refused' });

  const switchOne = async (row: HeldRight, on: boolean) => {
    if (on) {
      const { refusal } = await rights.give([{ row }]);
      if (refusal !== undefined) refuse(words(refusal));
      return;
    }
    const refusal = await rights.takeBack([row]);
    if (refusal !== null) refuse(words(refusal));
  };
  const takeAllBack = async (keys: readonly string[]): Promise<boolean> => {
    const refused = await rights.takeBack(keys.flatMap((key) => rights.find(key) ?? []).filter((r) => r.on));
    if (refused !== null) refuse(words(refused));
    return refused === null;
  };
  const giveAll = async (which: readonly HeldRight[], tell: boolean) => {
    if (which.length === 0) return;
    const { on, refusal } = await rights.give(which.map((row) => ({ row })));
    if (refusal !== undefined) refuse(words(refusal));
    else if (tell && on.length > 0) {
      const single = off.length - on.length === 1 ? off.find((r) => r.right.oneByOne === true) : undefined;
      const said = countText(t, 'agentRights.allowed', on.length);
      say(single === undefined ? said : t('agentRights.allButOne', { allowed: said, name: nameOf(t, single.right, locale) }), () => takeAllBack(on));
    }
  };
  const leaveRest = async () => {
    const given = rows.filter((r) => r.on).length;
    const left = await rights.leave(mine);
    if ('refusal' in left) return refuse(words(left.refusal));
    const stays = countText(t, 'agentRights.stays', mine.length);
    const undo = async () => {
      const refusal = await left.undo();
      if (refusal !== null) refuse(words(refusal));
      return refusal === null;
    };
    // The allowed ones stay allowed, so the line must not say that they were taken back.
    say(given > 0 ? countText(t, 'agentRights.allowedRest', mine.length, { allowed: countText(t, 'agentRights.allowed', given) }) : stays, undo, undefined, stays);
  };
  const way = (right: Right, refusal: Err) => {
    if (right.kind === 'dial') return undefined;
    // While no rule books by itself, the setting is what has to change, not the rule.
    const setting = refusal.error === 'autobook_off' ? 'rules.autobook' : right.kind === 'setting' ? right.ref : null;
    if (setting === null) return { label: t(`agentRights.way.${right.kind}`), run: () => navigate(WAY[right.kind as keyof typeof WAY]) };
    const section = catalog?.settings.find((s) => s.key === setting)?.section ?? 'agent';
    return { label: t('agentRights.way.setting'), run: () => navigate(`/settings/${section}?focus=${encodeURIComponent(setting)}`) };
  };

  if (gone) return <>{toast}</>;
  return (
    <div className="att-rights" data-open={open ? '' : undefined} ref={(el) => (box(el), void (root.current = el))}>
      <button type="button" className="att-rights-line" aria-expanded={open} aria-controls={open ? `${id}-in` : undefined} ref={focusRef} tabIndex={tabIndex} onFocus={onFocus} onClick={() => setOpen((x) => !x)}>
        <AgentGlyph size={16} />
        <span className="att-rights-words">
          <span className="att-rights-title">{unsure ? t('agentRights.title') : total === 0 ? t(rows.some(isTold) ? 'agentRights.title' : 'agentRights.allAllowed') : countText(t, 'agentRights.offCount', total)}</span>
          <span className="att-rights-since">{t('agentRights.since')}</span>
        </span>
        <span className="att-rights-date t-num">{formatDate(since).slice(0, 6)}</span>
        <span className="att-rights-turn">
          <ChevronDownGlyph size={16} />
        </span>
      </button>
      {open && (
        <div className="att-rights-in" id={`${id}-in`} role="group" aria-label={t('agentRights.title')} aria-busy={loaded.state === 'reading'}>
          {rights.doubt ? (
            <div className="ar-fail" role="alert">
              <WarnTriangleGlyph size={16} />
              <span>{t('errors.unsure')}</span>
              <span className="ar-acts">
                <button type="button" className="btn btn--secondary" onClick={rights.askAgain}>
                  {t('agentRights.again')}
                </button>
              </span>
            </div>
          ) : loaded.state === 'failed' ? (
            <div className="ar-fail" role="alert">
              <WarnTriangleGlyph size={16} />
              <span>{t('agentRights.failed')}</span>
              <span className="ar-acts">
                <button type="button" className="btn btn--secondary" onClick={rights.retry}>
                  {t('agentRights.again')}
                </button>
                <CopyButton icon value={`${t('agentRights.failed')} (${loaded.error.error})`} label={t('agentRights.copy')} context={loaded.error.error} />
              </span>
            </div>
          ) : ready ? (
            <>
              {((mine.length > 0 && rights.mayLeave) || plain.length > 1) && (
                <div className="ar-head" data-phone={phone ? '' : undefined}>
                  <span className="ar-acts">
                    {mine.length > 0 && rights.mayLeave && (
                      <button type="button" className="btn btn--secondary" onClick={() => void leaveRest()}>
                        {t(rows.length === 1 ? 'agentRights.leaveOne' : off.length < rows.length ? 'agentRights.leaveRest' : 'agentRights.leaveAll')}
                      </button>
                    )}
                    {plain.length > 1 && (
                      <button type="button" className="btn btn--secondary" onClick={() => void giveAll(plain, true)}>
                        <DoneGlyph size={16} />
                        {plain.length === off.length && hidden === 0 ? t('agentRights.allowAll') : t('agentRights.allowMany', { count: plain.length })}
                      </button>
                    )}
                  </span>
                </div>
              )}
              <RightRows
                workspaceId={workspaceId}
                rows={rows}
                mode="list"
                today={today}
                offers={rights.offers}
                more={rights.more}
                busy={rights.busy}
                relimit={rights.mayLeave}
                hidden={hidden}
                seers={rights.seers}
                holders={rights.holders}
                way={way}
                onSwitch={(key, on) => {
                  const row = rights.find(key);
                  if (row !== undefined) void switchOne(row, on);
                }}
                onValue={(key, value) => {
                  const row = rights.find(key);
                  // A rule that books is taken back and given again with the new limit; a refusal of that is told in its row.
                  if (row !== undefined) void (row.on && row.right.kind === 'autobook' ? rights.regive(row, value) : rights.give([{ row, value }])).then(({ refusal }) => refusal !== undefined && refuse(words(refusal)));
                }}
                onKind={(kind, on) => void (on ? giveAll(rights.ofKind(kind, true), false) : takeAllBack(rights.ofKind(kind, false).map((r) => keyOf(r.right))))}
                onAdd={(right, value) =>
                  void rights
                    .give([{ row: { right, on: false, open: false, added: true }, ...(value === undefined ? {} : { value }) }])
                    .then(({ refusal }) => refusal !== undefined && refuse(`${nameOf(t, right, locale)}: ${words(refusal)}`))
                }
              />
            </>
          ) : null}
        </div>
      )}
      {rights.doubt ? null : toast}
    </div>
  );
}
