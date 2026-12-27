/** A stored VAT code as a person reads it in a cell: the code, «Ohne MWST» for the word `none`, blank for no code yet. */
export function vatWord(t: (key: string) => string, code: string | null | undefined): string {
  return code === 'none' ? t('taxCode.none') : (code ?? '');
}
