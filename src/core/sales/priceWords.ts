/**
 * D04: the words of a price, shared by the steps of today's prices (`priceExplain.ts`) and those of rules
 * (`priceRuleTry.ts`), so an amount, a day and a percent read the same in both.
 */
/** A sentence for a person or an agent, in both languages; the Studio shows it in the person's. */
export interface Words {
  en: string;
  de: string;
}

export const money = (minor: number): string => {
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  return `${minor < 0 ? '-' : ''}${whole}.${String(abs % 100).padStart(2, '0')}`;
};
export const signed = (minor: number): string => (minor > 0 ? `+${money(minor)}` : money(minor));
export const day = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
export const trimmed = (n: number, digits: number): string => n.toFixed(digits).replace(/\.?(?<!0)0+$/, '');
export const percent = (bp: number): string => `${bp > 0 ? '+' : ''}${trimmed(bp / 100, 2)} %`;
export const qty = (milli: number): string => trimmed(milli / 1000, 3).replace(/^$/, '0');
export const same = (text: string): Words => ({ en: text, de: text });
export const both = (en: string, de: string): Words => ({ en, de });
export const per = (name: string | null): Words => (name === null ? same('') : both(` per ${name}`, ` pro ${name}`));
