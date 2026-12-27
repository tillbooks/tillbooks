/**
 * What stands about the customer of an opened row, each value changed where it stands (stories O4 and O5 of
 * `docs/ux/offene-posten-3-frame.md`): may they order, their limit with what they owe and have on order against it, who
 * pays their invoices, and the money of theirs that waits. Words, order and ticks are those of the picked page
 * (`docs/planning/artifacts/offene-posten-3-options.html`, view `grid`).
 *
 * Read when the row opens, read again after each change. A customer the page cannot read about shows no line at all:
 * nothing is said that the engine did not say.
 */
import { useCallback, useEffect, useState } from 'react';

import { formatDate, formatMoney, useI18n } from '../../../i18n';
import { CAP, useCan } from '../../../lib/capabilities';
import { ChoiceAmount } from '../../../components/ChoiceAmount';
import { ChoiceCell, type Choice } from '../../../components/ChoiceCell';
import { todayIso } from '../model';
import type { Credits } from '../views';
import { refusalWords, type Answer, type Standing } from './acts';
import { useChanges } from './Changes';
import { DEFAULT_OFFERS, blockScopeToSend, pauseDefault } from './offers';

export { pauseDefault };

export function CustomerLine({ customerId, base, credits = [] }: { customerId: string; base: string; /** What is received from them and not assigned, per currency. */ credits?: Credits }) {
  const { t, locale } = useI18n();
  const changes = useChanges();
  const mayMaster = useCan(CAP.manageMasterData);
  const mayPay = useCan(CAP.pay);
  const { pauseUntil, blockScope: blockSetting } = changes?.offers ?? DEFAULT_OFFERS;
  const [standing, setStanding] = useState<Standing | null>(null);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<{ of: 'standing' | 'limit' | 'head'; words: string } | null>(null);
  const stateOpen = useState(false);
  const limitOpen = useState(false);
  const headOpen = useState(false);
  const [companies, setCompanies] = useState<{ id: string; name: string }[] | null>(null);
  const acts = changes?.acts;

  const read = useCallback(async () => {
    if (acts === undefined) return;
    setStanding(await acts.standingOf(customerId));
  }, [acts, customerId]);
  useEffect(() => {
    void read();
  }, [read]);
  const headShown = headOpen[0];
  useEffect(() => {
    if (!headShown || acts === undefined) return undefined;
    let live = true;
    void acts.companies().then((found) => { if (live) setCompanies(found ?? []); });
    return () => { live = false; };
  }, [headShown, acts]);

  if (changes === null || standing === null) return null;

  const store = async (of: 'standing' | 'limit' | 'head', close: () => void, send: () => Promise<Answer>, said: (body: Record<string, unknown>) => string, back: () => Promise<Answer>) => {
    if (busy) return;
    setBusy(true);
    setRefusal(null);
    const answer = await send();
    setBusy(false);
    if (!answer.ok) return setRefusal({ of, words: refusalWords(t, locale, of, answer.error) });
    close();
    await read();
    changes.changed(said(answer.body), { of, run: async () => { const undone = await back(); await read(); return undone; } });
  };

  const today = todayIso();
  // The engine's own test (`today > active_until`). A customer both blocked and ended reads `blocked`, and is ended all the same.
  const ended = standing.state === 'inactive' || (standing.activeUntil !== null && today > standing.activeUntil);
  const was = { blockScope: standing.blockScope, blockReason: standing.blockReason, pausedFrom: standing.pausedFrom, pausedTo: standing.pausedTo };
  const setState = (fields: Parameters<NonNullable<typeof acts>['setStanding']>[1], words: string) =>
    void store('standing', () => stateOpen[1](false), () => changes.acts.setStanding(customerId, fields), () => words, () => changes.acts.setStanding(customerId, { ...was, ...(was.blockScope === null ? { blockReason: null } : {}) }));
  const pausedTo = standing.state === 'paused' ? standing.pausedTo : null;
  const until = pausedTo ?? pauseDefault(today, pauseUntil);
  const pause = (day: string) => setState({ blockScope: null, pausedFrom: today, pausedTo: day }, t('openItems.change.state.pausedStored', { date: formatDate(day) }));
  const stateWord =
    standing.state === 'blocked' ? t('openItems.change.state.blocked') : standing.state === 'paused' && pausedTo !== null ? t('openItems.change.state.pausedUntil', { date: formatDate(pausedTo) }) : standing.state === 'inactive' ? t('openItems.change.state.ended') : t('openItems.change.state.free');
  const stateChoices: Choice[] = [
    { key: 'free', label: t('openItems.change.state.freeChoice'), checked: standing.state === 'active', onPick: () => (standing.state === 'active' ? stateOpen[1](false) : setState({ blockScope: null, pausedFrom: null, pausedTo: null }, t('openItems.change.state.freeStored'))) },
    { key: 'pause', label: t('openItems.change.state.pauseChoice'), end: formatDate(until), checked: standing.state === 'paused', onPick: () => (standing.state === 'paused' ? stateOpen[1](false) : pause(until)) },
    // One click: the engine keeps a reason with every block, and this one says where it was set.
    { key: 'blocked', label: t('openItems.change.state.blockedChoice'), checked: standing.state === 'blocked', onPick: () => (standing.state === 'blocked' ? stateOpen[1](false) : setState({ blockScope: blockScopeToSend(blockSetting, standing.blockScope), blockReason: t('openItems.change.state.blockReason') }, t('openItems.change.state.blockedStored'))) },
  ];

  const limit = standing.creditLimitMinor;
  const used = standing.exposureMinor;
  const over = limit !== null && used !== null && used > limit;
  const share = limit === null || used === null ? null : limit <= 0 ? Number(used > 0) : Math.max(0, used / limit);
  const setLimit = (minor: number | null) => {
    if (minor === limit) return limitOpen[1](false);
    void store('limit', () => limitOpen[1](false), () => changes.acts.setLimit(customerId, minor), (body) => (body.waiting === true ? t('openItems.change.limit.waits') : minor === null ? t('openItems.change.limit.noneStored') : t('openItems.change.limit.stored', { amount: formatMoney(minor, base) })), () => changes.acts.setLimit(customerId, limit));
  };

  const head = standing.headOffice;
  const payer = head !== null && head.pays ? head : null;
  // The company in force keeps its place in the list, ticked. One the list does not hold (archived) stands first.
  const listed = (companies ?? []).filter((c) => c.id !== customerId);
  const offered = payer === null || listed.some((c) => c.id === payer.contactId) ? listed : [{ id: payer.contactId, name: payer.name }, ...listed];
  // «Zahlt selbst» keeps the customer under its head office and only says who pays: ending the relation is the contact's.
  const setHead = (to: { id: string; name: string } | null) =>
    void store(
      'head',
      () => headOpen[1](false),
      () => (to === null ? changes.acts.setHeadOffice(customerId, head?.contactId ?? null, false) : changes.acts.setHeadOffice(customerId, to.id)),
      () => (to === null ? t('openItems.change.head.selfStored') : t('openItems.change.head.stored', { name: to.name })),
      () => changes.acts.setHeadOffice(customerId, head?.contactId ?? null, head?.pays ?? true),
    );
  const headChoices: Choice[] = [
    { key: 'self', label: t('openItems.change.head.selfChoice'), checked: payer === null, onPick: () => (payer === null ? headOpen[1](false) : setHead(null)) },
    ...offered.map((c) => ({ key: c.id, label: c.name, checked: c.id === payer?.contactId, onPick: () => (c.id === payer?.contactId ? headOpen[1](false) : setHead(c)) })),
  ];
  const forget = () => setRefusal(null);
  const said = (of: 'standing' | 'limit' | 'head') => (refusal?.of === of ? refusal.words : null);

  return (
    <dl className="oi-change-customer">
      <div>
        <dt>{t('openItems.change.state.label')}</dt>
        <dd>
          <ChoiceCell
            label={t('openItems.change.state.label')}
            value={stateWord}
            // An ended customer (`activeUntil` passed, whatever else stands: a block outranks it in `state`) is not set free from here: neither «Frei» nor a pause changes that
            // state, and a choice that changes nothing must not say it did. The end is taken back on the contact.
            readOnly={!mayMaster || ended}
            choices={stateChoices}
            openState={stateOpen}
            onOpenChange={forget}
            busy={busy}
            refusal={said('standing')}
          />
        </dd>
      </div>
      <div>
        <dt>{t('openItems.change.limit.label')}</dt>
        <dd>
          <ChoiceCell
            label={t('openItems.change.limit.label')}
            value={limit === null ? t('openItems.change.limit.none') : formatMoney(limit, base)}
            readOnly={!mayMaster}
            choices={[{ key: 'none', label: t('openItems.change.limit.noneChoice'), checked: limit === null, onPick: () => setLimit(null) }]}
            openState={limitOpen}
            onOpenChange={forget}
            busy={busy}
            refusal={said('limit')}
            typed={() => <ChoiceAmount label={t('openItems.change.limit.label')} currency={base} start={limit} disabled={busy} onBad={(typed) => changes.tell(t('openItems.change.limit.noAmount', { typed }))} onStore={setLimit} />}
          />
          {share !== null && (
            <span className={`oi-change-bar ${over ? 'oi-change-bar--over' : ''}`.trim()} role="img" aria-label={t('openItems.change.limit.share', { share: Math.round(share * 100) })}>
              <span style={{ width: `${Math.min(100, share * 100)}%` }} />
            </span>
          )}
          {standing.limitWaitingMinor !== undefined && <span className="oi-dim">{t('openItems.change.limit.waiting', { amount: standing.limitWaitingMinor === null ? t('openItems.change.limit.none') : formatMoney(standing.limitWaitingMinor, base) })}</span>}
        </dd>
      </div>
      {standing.company !== null && (
        <div>
          <dt>{t('openItems.change.head.label')}</dt>
          <dd>
            <ChoiceCell
              label={t('openItems.change.head.label')}
              value={payer !== null ? payer.name : t('openItems.change.head.self')}
              // A person belongs to no head office: the engine would refuse every choice.
              readOnly={!(mayMaster && mayPay && standing.company)}
              choices={headChoices}
              openState={headOpen}
              onOpenChange={forget}
              busy={busy || companies === null}
              refusal={said('head')}
            />
          </dd>
        </div>
      )}
      {credits.filter((c) => c.amountMinor > 0).map((c) => (
        <div key={c.currency}>
          <dt>{t('openItems.change.credit')}</dt>
          <dd><b className="t-num">{formatMoney(c.amountMinor, c.currency)}</b></dd>
        </div>
      ))}
    </dl>
  );
}

