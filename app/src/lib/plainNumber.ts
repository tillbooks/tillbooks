/** A number as every list writes it: 1'234.5. */
export function plainNumber(value: number): string {
  const [whole = '', part] = Math.abs(value).toString().split('.');
  return `${value < 0 ? '-' : ''}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, "'")}${part === undefined ? '' : `.${part}`}`;
}
