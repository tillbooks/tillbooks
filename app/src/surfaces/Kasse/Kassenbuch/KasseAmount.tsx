/** D243, the Kasse's one money cell (class f), shared by every Kasse list and bar. */
import { SignedAmount } from '../../../components/SignedAmount';

/**
 * A figure of the Kasse in the Studio's one money format (class f): «CHF -18.40», the plain minus in the danger ink
 * and the figure in ink (DESIGN Money), never the whole figure red. A plus only where the person's sign style wants
 * one (`plus`, for a difference).
 */
export function KasseAmount({ minor, currency, plus = false, className }: { minor: number; currency: string; plus?: boolean; className?: string }) {
  return <SignedAmount minor={minor} currency={currency} minus="-" spaced plus={plus} cls="kasse-amt" {...(className !== undefined ? { className } : {})} />;
}
