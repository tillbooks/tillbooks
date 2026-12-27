/**
 * D04.1 (US-D04.1): the unit price of a stored line, and one click deeper the steps that led to it.
 *
 * The price itself is the control: no mark, no badge, no caption. The card opens below it in the overlay layer: the
 * steps, the price, then what did not count, dimmed, with its reason in a few words. The names and the sentence about
 * the line come from the engine in the person's language (`words`), so the Studio, an agent and the paper say the
 * same; the Studio works out nothing. Without the rights, or on a line without an item, the price is plain text.
 *
 * `PriceStepsPanel` is the content alone, for a page that has its own way in (the invoice editor opens it below the
 * line from its mark): give it a stored line's id and the currency of the document. It reads by itself and holds
 * nothing of the page. It answers for the line as it is STORED, so mount it anew after a save.
 */
import { useEffect, useId, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { formatDate, formatMoney, useI18n } from '../../i18n';
import { FloatingCard } from '../../components/FloatingCard';
import { Skeleton, refusalText } from '../../components/states';
import './PriceSteps.css';

interface Words {
  en: string;
  de: string;
}

interface Step {
  n: number;
  name: Words;
  kind: 'price' | 'sum' | 'percent' | 'amount' | 'unit';
  bp?: number;
  effectMinor: number | null;
  afterMinor: number;
  perUnit: string | null;
  factor?: { num: number; den: number };
}

interface NotUsed {
  reason: string;
  name: Words;
  priceMinor?: number;
  bp?: number;
  amountMinor?: number;
  currency?: string;
  perUnit?: string | null;
  from?: string;
  until?: string;
  words: Words;
}

interface Answer {
  /** `stored`: the steps kept when the line was priced. `recorded`: what the prices of today say about it. */
  from?: string;
  priceMinor?: number;
  currency?: string;
  unit?: string | null;
  steps: Step[];
  notUsed: NotUsed[];
  line?: { state: string; words: Words };
}

export interface PriceStepsProps {
  lineId?: string | null;
  itemId?: string | null;
  priceMinor: number;
  currency: string;
}

const percent = (bp: number): string => `${bp < 0 ? '−' : '+'}${String(Math.abs(bp) / 100)} %`;

export function PriceSteps({ lineId, itemId, priceMinor, currency }: PriceStepsProps) {
  const { can } = useCapabilities();
  const text = formatMoney(priceMinor, currency);
  const readable = typeof lineId === 'string' && typeof itemId === 'string' && can(CAP.readMasterData) && can(CAP.readSales);
  return readable ? <PriceButton lineId={lineId} text={text} currency={currency} /> : <>{text}</>;
}

export interface PriceStepsPanelProps {
  /** The id of a stored line of a quote, an order, an invoice or a credit note. */
  lineId: string;
  /** The currency of its document. */
  currency: string;
  /** The id of the heading, for the dialog that holds the panel. */
  titleId?: string;
}

/** The steps of one stored line, read when it is mounted. */
export function PriceStepsPanel({ lineId, currency, titleId }: PriceStepsPanelProps) {
  const { t, locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const say = (w: Words): string => (locale === 'en' ? w.en : w.de);

  useEffect(() => {
    let live = true;
    setAnswer(null);
    setError(null);
    void client.call('price_explain', { workspaceId, lineId }).then((res) => {
      if (!live) return;
      if (isErr(res.body)) setError(res.body);
      else setAnswer(res.body as unknown as Answer);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, lineId]);

  const differs = answer?.line?.state !== 'same';
  const other = answer?.currency !== undefined && answer.currency !== currency;
  const amount = (minor: number, c: string | undefined = answer?.currency): string => formatMoney(minor, c ?? currency);

  return (
    <div className="price-steps-panel">
      <h3 id={titleId} className="price-steps-title">{t(answer?.from === 'stored' ? 'priceSteps.titleStored' : 'priceSteps.title')}</h3>
      {error !== null && <p className="price-steps-line" role="alert">{refusalText(t, error)}</p>}
      {error === null && answer === null && <Skeleton rows={2} />}
      {answer !== null && (
        <>
          {differs && answer.line !== undefined && <p className="price-steps-line">{say(answer.line.words)}</p>}
          {answer.steps.length > 0 && (
            <ol className="price-steps-list">
              {answer.steps.map((s) => (
                <li key={s.n} className="price-steps-row">
                  <span>{say(s.name)}</span>
                  <span className="price-steps-effect t-num">
                    {s.kind === 'percent' && s.bp !== undefined ? percent(s.bp) : s.kind === 'amount' && s.effectMinor !== null ? formatMoney(s.effectMinor, answer.currency ?? currency, { signed: true }) : s.kind === 'unit' ? (s.perUnit ?? '') : ''}
                  </span>
                  <span className="price-steps-amount t-num t-money">{amount(s.afterMinor)}</span>
                </li>
              ))}
            </ol>
          )}
          {answer.priceMinor !== undefined && (answer.steps.length > 1 || other || differs) && (
            <p className="price-steps-row price-steps-total">
              <span>{t('priceSteps.price')}</span>
              <span className="price-steps-effect">{answer.unit ?? ''}</span>
              <span className="price-steps-amount t-num t-money">{amount(answer.priceMinor)}</span>
            </p>
          )}
          {answer.notUsed.length > 0 && (
            <ul className="price-steps-list price-steps-unused" aria-label={t('priceSteps.notUsed')}>
              {answer.notUsed.map((x, i) => (
                <li key={`${x.reason}-${i}`} className="price-steps-row" title={say(x.words)}>
                  <span>{say(x.name)}</span>
                  <span className="price-steps-effect">{t(`priceSteps.reason.${x.reason}`, { day: formatDate(x.until ?? x.from ?? '') })}</span>
                  <span className="price-steps-amount t-num t-money">
                    {x.priceMinor !== undefined ? amount(x.priceMinor, x.currency) : x.bp !== undefined ? percent(x.bp) : x.amountMinor !== undefined ? formatMoney(x.amountMinor, x.currency ?? currency, { signed: true }) : ''}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function PriceButton({ lineId, text, currency }: { lineId: string; text: string; currency: string }) {
  const { t } = useI18n();
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    card.current?.focus();
    const close = (back: boolean): void => {
      setOpen(false);
      if (back) trigger.current?.focus();
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      // The card closes, not the drawer it may stand over.
      e.stopPropagation();
      close(true);
    };
    const onPress = (e: MouseEvent): void => {
      const at = e.target as Node;
      if (card.current?.contains(at) !== true && trigger.current?.contains(at) !== true) close(false);
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onPress);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onPress);
    };
  }, [open]);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="price-steps-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('priceSteps.open', { price: text })}
        onClick={() => setOpen((v) => !v)}
      >
        {text}
      </button>
      <FloatingCard
        open={open}
        anchorRef={trigger}
        cardRef={card}
        dialog
        tabIndex={-1}
        aria-labelledby={titleId}
        estimate={220}
        onDismiss={() => setOpen(false)}
        className="price-steps-popover"
      >
        <PriceStepsPanel lineId={lineId} currency={currency} titleId={titleId} />
      </FloatingCard>
    </>
  );
}

export default PriceSteps;
