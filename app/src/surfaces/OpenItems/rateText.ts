/** An exchange rate as it is shown: four decimals at least, more only where the rate has them. */
export function rateText(rate: string): string {
  const [whole = '', decimals = ''] = rate.split('.');
  return /^\d+$/.test(whole) && /^\d*$/.test(decimals) ? `${whole}.${decimals.padEnd(4, '0')}` : rate;
}
