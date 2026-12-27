/**
 * D271 (owner's pick B "Zwei Stapel", 12.12.2026; `bank.list_model = groups`, the default): the head of one of the two
 * groups on the tab «Zu buchen», as the mockup draws it (option B, `.gh`): the group's tick in the box column, then the
 * group's mark, its name, its count, its sum at the right end, and the fold chevron. The tick only SELECTS the group's
 * lines; the act stays the pick bar's «n freigeben». A head is one item of the list, its lines follow it.
 */
import { useId } from 'react';

import { useT } from '../../i18n';
import { SignedAmount } from '../../components/SignedAmount';
import { Tooltip } from '../../components/Tooltip';
import { ChevronDownGlyph, OpenRingGlyph, VOCABULARY } from '../../components/icons';
import type { BankGroup } from './bankGroups';

const ApproveGlyph = VOCABULARY.approve.glyph;

/** The sums of a group, one per currency, in a stable order (a group may mix CHF and EUR lines). */
export function groupSumsOf(lines: readonly { amountMinor: number; currency: string }[]): { currency: string; minor: number }[] {
  const sums = new Map<string, number>();
  for (const l of lines) sums.set(l.currency, (sums.get(l.currency) ?? 0) + l.amountMinor);
  return [...sums.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([currency, minor]) => ({ currency, minor }));
}

export interface BankGroupHeadProps {
  group: BankGroup;
  lines: readonly { bankTxnId: string; amountMinor: number; currency: string }[];
  picked: ReadonlySet<string>;
  /** Tick (true) or untick (false) every line of the group. */
  onPick: (ids: readonly string[], on: boolean) => void;
  folded: boolean;
  onFold: () => void;
  disabled?: boolean;
}

export function BankGroupHead({ group, lines, picked, onPick, folded, onFold, disabled = false }: BankGroupHeadProps) {
  const t = useT();
  const headId = useId();
  const name = t(group === 'needs' ? 'bankInbox.group.needs' : 'bankInbox.group.ready');
  const ids = lines.map((l) => l.bankTxnId);
  const all = ids.length > 0 && ids.every((id) => picked.has(id));
  const some = !all && ids.some((id) => picked.has(id));
  const sums = groupSumsOf(lines);
  const foldWords = t(folded ? 'bankInbox.group.unfold' : 'bankInbox.group.fold');
  return (
    <div className="bank-group bz-sub" role="listitem" data-group={group} data-folded={folded ? 'true' : undefined} aria-labelledby={headId}>
      <span className="bz-c bz-c--box">
        {ids.length > 0 && (
          <label className="check-cell">
            <input
              type="checkbox"
              data-pick-group={group}
              aria-label={t('bankInbox.group.pick', { name })}
              checked={all}
              disabled={disabled}
              ref={(el) => {
                if (el !== null) el.indeterminate = some;
              }}
              onChange={() => onPick(ids, !all)}
            />
          </label>
        )}
      </span>
      {/* The whole head folds its group (the fold is a text button, so no icon-only control): mark, name, count, sum, and
          the chevron last, as the mockup draws it. A chevron needs no words on hover (24.12.2026). */}
      <h3 className="bank-group__title" id={headId}>
        <Tooltip content={foldWords} quiet>
          <button type="button" className="bank-group__fold" aria-expanded={!folded} data-group-fold={group} onClick={onFold}>
            <span className={group === 'needs' ? 'bank-group__lead bank-group__lead--needs' : 'bank-group__lead'}>
              {group === 'needs' ? <OpenRingGlyph size={16} aria-hidden="true" /> : <ApproveGlyph size={16} aria-hidden="true" />}
            </span>
            <span className="bank-group__name">{name}</span>
            <span className="bank-group__n t-num">{lines.length}</span>
            <span className="bank-group__sum" data-group-sum={group}>
              {sums.map((s) => (
                <SignedAmount key={s.currency} minor={s.minor} currency={s.currency} className="bank-group__sum-one" />
              ))}
            </span>
            <span className={folded ? 'bank-group__chev bank-group__chev--shut' : 'bank-group__chev'} aria-hidden="true">
              <ChevronDownGlyph size={16} />
            </span>
          </button>
        </Tooltip>
      </h3>
    </div>
  );
}

/** A group with no line: its words, so the person knows the group is empty rather than missing. */
export function BankGroupEmpty({ group }: { group: BankGroup }) {
  const t = useT();
  return (
    <div className="bank-group-empty bz-sub" role="listitem" data-group-empty={group}>
      <span className="bank-group-empty__words">
        <ApproveGlyph size={16} aria-hidden="true" />
        {t(group === 'needs' ? 'bankInbox.group.emptyNeeds' : 'bankInbox.group.emptyReady')}
      </span>
    </div>
  );
}
