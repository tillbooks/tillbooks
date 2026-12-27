import { formatDate, type Locale } from '../i18n';

type T = (key: string, vars?: Record<string, string>) => string;

interface RestoredNumbers {
  backupTakenAt: string | null;
  /** Without `next`, the caller may not open that series' list and is told nothing of it. */
  series: { series: string; place: string | null; next?: string; sourceKnown: boolean; sourceNumbers?: { from: string; to: string }[]; sourceNumbersMore?: number; movedFrom?: string }[];
}

/** The most numbers or ranges one line names. */
const NAMED = 3;

/** G04 item 17: the numbers that would come twice, or that nobody here can know it; nothing when there is nothing to look at. */
function numberNotice({ backupTakenAt, series }: RestoredNumbers, t: T): string | null {
  const twice = series.filter((s) => s.sourceNumbers !== undefined && s.movedFrom === undefined);
  if (twice.length > 0) {
    const names = twice.flatMap((s) =>
      s.sourceNumbers!.map(({ from, to }) => {
        const range = from === to ? from : t('data.restore.numbers.range', { from, to });
        return s.series === 'cash_receipt' ? t('data.restore.numbers.receipt', { range, till: s.place ?? '' }) : range;
      }),
    );
    const more = names.length > NAMED || twice.some((s) => s.sourceNumbersMore !== undefined);
    const single = !more && names.length === 1 && twice[0]!.sourceNumbers!.every(({ from, to }) => from === to);
    return t(`data.restore.numbers.twice.${single ? 'one' : 'other'}`, { numbers: names.slice(0, NAMED).join(', ') + (more ? ` ${t('data.restore.numbers.more')}` : '') });
  }
  const invoice = series.find((s) => s.series === 'invoice');
  if (invoice?.next === undefined || invoice.sourceKnown) return null;
  return backupTakenAt === null
    ? t('data.restore.numbers.unknownNoDate', { next: invoice.next })
    : t('data.restore.numbers.unknown', { at: formatDate(backupTakenAt), next: invoice.next });
}

/** What a restore's answer asks a person to do before all is as it was: numbers, portal links, settings, the people of closing steps, the agent's rights. */
export function restoreNotices(body: unknown, t: T, locale: Locale): string[] {
  const { documentNumbers, portalLinksAwaitingHandover: links = 0, settingsLeftOut: left = [], closingPeopleLeftOut: steps = 0, agentPowersOff: powers = 0 } = body as {
    documentNumbers?: RestoredNumbers;
    portalLinksAwaitingHandover?: number;
    settingsLeftOut?: { key: string; label: Record<Locale, string> }[];
    closingPeopleLeftOut?: number;
    agentPowersOff?: number;
  };
  const notices: string[] = [];
  const numbers = documentNumbers === undefined ? null : numberNotice(documentNumbers, t);
  if (numbers !== null) notices.push(numbers);
  if (links > 0) notices.push(t(`data.restore.portalLinks.${links === 1 ? 'one' : 'other'}`, { count: String(links) }));
  if (left.length > 0) notices.push(t('data.restore.settingsLeftOut', { names: left.map((s) => s.label[locale]).join(', ') }));
  if (steps > 0) notices.push(t(`data.restore.closingPeople.${steps === 1 ? 'one' : 'other'}`, { count: String(steps) }));
  if (powers > 0) notices.push(t(`data.restore.agentPowers.${powers === 1 ? 'one' : 'other'}`, { count: String(powers) }));
  return notices;
}
