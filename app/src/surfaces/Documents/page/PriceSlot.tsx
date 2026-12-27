/**
 * Where the price of a position comes from (P12b), in one sign beside the price and in words below the open position.
 * The sign opens the place below the line, on a draft and on an issued document; `PriceSlot` is its part about the price.
 */
import { CAP, useCapabilities } from '../../../lib/capabilities';
import { InvoiceGlyph, ResetGlyph, TagGlyph, VOCABULARY } from '../../../components/icons';
import { useT } from '../../../i18n';
import { PriceStepsPanel } from '../../Items/PriceSteps';
import type { PageLine } from './draftTypes';
import { PickIcon } from './bound';
import { usePage } from './pageContext';
import { Ib } from './parts';

export type LineOrigin = 'calculated' | 'typed' | 'source';

/** The origin worth a sign: none while the price is open, and none on free text, where every price is typed. */
export function originOf(line: PageLine): LineOrigin | null {
  if (line.priceOpen === true) return null;
  if (line.priceOrigin === 'source') return 'source';
  if (line.itemId === null) return null;
  return line.priceOrigin === 'typed' ? 'typed' : line.priceOrigin === 'calculated' ? 'calculated' : null;
}

const SIGN = { calculated: TagGlyph, typed: VOCABULARY.edit.glyph, source: InvoiceGlyph } as const;

function useOriginWords(line: PageLine, origin: LineOrigin | null): string {
  const t = useT();
  if (origin === null) return '';
  const number = line.source?.number ?? null;
  return origin === 'source' && number !== null ? t('beleg.price.sourceOf', { number }) : t(`beleg.price.${origin}`);
}

export function PriceMark({ line, n, open, onPress }: { line: PageLine; n: number; open: boolean; onPress: () => void }) {
  const t = useT();
  const origin = originOf(line);
  const words = useOriginWords(line, origin);
  if (origin === null) return null;
  const Sign = SIGN[origin];
  return (
    <Ib name={t('beleg.price.mark', { n, origin: words })} tip={words} className={`is-small beleg-pmark is-${origin}`} data-origin={origin} aria-expanded={open} onClick={onPress}>
      <Sign size={14} />
    </Ib>
  );
}

/**
 * Every step of a price (US-D04.1), below the open position. The panel answers for the line as it is stored, so
 * `PriceSlot` mounts this place anew after every stored save.
 */
export function PriceStepsPlace({ lineId, currency }: { lineId: string; currency: string }) {
  return <div className="beleg-price-steps" data-place="price-steps" data-line={lineId} data-currency={currency}><PriceStepsPanel lineId={lineId} currency={currency} /></div>;
}

export function PriceSlot({ documentId, lineId, n = 0 }: { documentId: string; lineId: string; n?: number }) {
  const t = useT();
  const { view, currency, derived, locked } = usePage();
  const { can } = useCapabilities();
  const line = view?.lines.find((l) => l.id === lineId);
  const origin = line === undefined ? null : originOf(line);
  const words = useOriginWords(line as PageLine, origin);
  if (line === undefined || origin === null) return null;
  const Sign = SIGN[origin];
  const steps = line.itemId !== null && can(CAP.readMasterData) && can(CAP.readSales);
  return (
    <>
      <div className="beleg-fl beleg-price-slot" data-document={documentId} data-price-slot={lineId}>
        <span aria-hidden="true">{t('beleg.price.label')}</span>
        <span className="beleg-price-words" role="group" aria-label={t('beleg.price.label')}>
          <Sign size={14} />
          {words}
          {origin === 'typed' && line.itemId !== null && !derived && !locked && (
            <PickIcon at={`line:${lineId}:price`} name={(of) => t('beleg.line.price', { n: of })} n={n} says={t('beleg.price.back')} words={t('beleg.price.calculated')} ops={() => [{ op: 'line_set', lineId, fields: { price: 'calculated' } }]}>
              <ResetGlyph size={16} />
            </PickIcon>
          )}
        </span>
      </div>
      {steps && <PriceStepsPlace key={`${lineId}:${view?.document.draftVersion ?? ''}`} lineId={lineId} currency={currency} />}
    </>
  );
}
