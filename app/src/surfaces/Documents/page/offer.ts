/**
 * What an offer says beside every other document (C02): whether it ran out, what the customer took, the versions before and
 * after it, and what became of it. Read off the engine's answer; the list and the page share the words.
 */
import type { StatusKind } from '../../../components/Status';
import { refusalText } from '../../../components/states';
import type { Err } from '../../../lib/client';
import type { DocumentDto } from '../model';
import type { Picks } from './pageContext';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** The Status kind per state (K-22): the shared glyph and the word, never colour alone. An offer that ran out needs attention. */
export const OFFER_KIND: Record<string, StatusKind> = {
  draft: 'neutral',
  issued: 'pending',
  sent: 'pending',
  accepted: 'success',
  converted: 'success',
  declined: 'inactive',
  superseded: 'inactive',
  cancelled: 'inactive',
  expired: 'warn',
};

export interface OfferNeighbour {
  id: string;
  number: string | null;
  version: number;
}

export interface OfferTarget {
  kind: string;
  id: string;
  number: string | null;
}

export interface Offer {
  /** The state as a person sees it: a sent offer past its day has run out, whether the nightly sweep wrote it or not. */
  state: string;
  version: number;
  declineReason: string | null;
  replaces: OfferNeighbour | null;
  replacedBy: OfferNeighbour | null;
  target: OfferTarget | null;
  /** Null until it is accepted. `gross` false: its VAT is not known, and the sum is net. */
  accepted: { picked: ReadonlySet<number>; minor: number; gross: boolean; options: { netMinor: number; vatMinor: number | null } } | null;
}

type Body = Record<string, unknown>;

export function offerOf(body: Body): Offer {
  const doc = body.document as DocumentDto & { version?: number; declineReason?: string | null; expired?: boolean };
  const figures = (body.figures ?? {}) as { offeredTotalMinor?: number; offeredGrossMinor?: number | null; accepted?: { pickedOptions?: number[]; totalMinor?: number; grossMinor?: number | null } };
  const acc = figures.accepted;
  // Two sums of the engine, with and without the options taken: what lies between them is what the options add.
  const net = (acc?.totalMinor ?? 0) - (figures.offeredTotalMinor ?? 0);
  const gross = typeof acc?.grossMinor === 'number' && typeof figures.offeredGrossMinor === 'number' ? acc.grossMinor - figures.offeredGrossMinor : null;
  return {
    state: doc.expired === true ? 'expired' : doc.status,
    version: doc.version ?? 1,
    declineReason: doc.declineReason ?? null,
    replaces: (body.replaces as OfferNeighbour | null | undefined) ?? null,
    replacedBy: (body.replacedBy as OfferNeighbour | null | undefined) ?? null,
    target: ((body.targets as OfferTarget[] | undefined) ?? [])[0] ?? null,
    accepted: acc === undefined ? null : { picked: new Set(acc.pickedOptions ?? []), minor: acc.grossMinor ?? acc.totalMinor ?? 0, gross: typeof acc.grossMinor === 'number', options: { netMinor: net, vatMinor: gross === null ? null : gross - net } },
  };
}

const KNOWN = ['validity_in_past', 'no_lines', 'quote_expired', 'edit_draft_instead', 'invalid_token', 'illegal_transition', 'invalid_reference', 'already_converted', 'unknown_position', 'option_not_picked', 'invalid_input', 'contact_archived'];

/** A refused act on an offer in its own words. */
export function offerRefusal(t: T, error: Err): string {
  // A line in a further unit whose setting is off by now: the sentence says what to do with the line.
  const units: Record<string, string> = (error as { setting?: unknown }).setting === 'items.units' ? { setting_off: 'quotes.error.units_off' } : {};
  return refusalText(t, error, { own: 'quotes.error', known: KNOWN, keys: { permission_denied: 'quotes.error.permissionDenied.write', ...units } });
}

/**
 * The rows under the total of an accepted offer: none where the two are one sum. Where they do not lead from the total on
 * the paper to the sum accepted (its VAT is not known, or the rate changed in between), that sum stands alone.
 */
export function underTotal<R extends { minor: number }>(rows: readonly R[], totalMinor: number | null): readonly R[] {
  const last = rows.at(-1);
  if (last === undefined) return rows;
  const leads = totalMinor !== null && rows.slice(0, -1).reduce((sum, r) => sum + r.minor, totalMinor) === last.minor;
  return !leads ? [last] : rows.length === 1 ? [] : rows;
}

/** What the body of the page shows of an offer beside its lines: the options taken, the sum accepted, why it was declined. */
export function offerParts(t: T, offer: Offer, picks: Picks | null) {
  const { accepted } = offer;
  return {
    picks,
    taken: accepted?.picked,
    // From the total offered to the sum accepted, row by row; `underTotal` says which of them stand there.
    after:
      accepted === null
        ? null
        : [
            ...(accepted.picked.size === 0 ? [] : [{ label: t('beleg.offer.optionsTaken'), minor: accepted.options.netMinor }]),
            ...(accepted.options.vatMinor === null || accepted.options.vatMinor === 0 ? [] : [{ label: t('beleg.offer.optionsVat'), minor: accepted.options.vatMinor }]),
            { label: t(accepted.gross ? 'quotes.field.acceptedTotal' : 'beleg.offer.acceptedNet'), minor: accepted.minor, strong: true },
          ],
    declined: offer.declineReason,
  };
}
