import { SignedAmount } from '../../components/SignedAmount';

/** A franc figure of the register: the list names «CHF» once in its column's head, and the figure then leaves it out. */
export const Chf = ({ minor }: { minor: number }) => <SignedAmount minor={minor} currency="CHF" plus={false} spaced />;

/** The column value of a franc figure; a missing one is blank and counts in no sum. */
export const chfValue = (minor: number | null | undefined): { minor: number; currency: string } | null =>
  typeof minor === 'number' ? { minor, currency: 'CHF' } : null;
