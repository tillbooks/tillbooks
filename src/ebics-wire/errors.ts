/**
 * errors.ts: the EBICS return codes the wire itself must recognise, and nothing more.
 *
 * A36 (section 6, wire row `errors.ts`; design rev 13, "the wire authenticates, then reports facts"):
 * the wire reports every bank answer RAW, as `{ technical, business }`, and the TILL core owns the one
 * return-code taxonomy (level, phase, evidence). The wire never maps a code to a conclusion. The old
 * `EBICS_INVALID_USER_STATE` alias, which treated 091002 on INI/HIA as "already initialised, fine", is
 * gone: on INI and HIA EBICS reports a wrong subscriber and a wrong state alike as 091002 (EBICS 3.0
 * section 4.4.1.2), so only the core, which knows whether the other leg was confirmed, can read it.
 *
 * The three codes below are the ones the wire needs to know what "done" means for a phase:
 *  - 000000 EBICS_OK: an initialisation or transfer completed;
 *  - 011000 EBICS_DOWNLOAD_POSTPROCESS_DONE: the bank accepted a POSITIVE receipt;
 *  - 011001 EBICS_DOWNLOAD_POSTPROCESS_SKIPPED: the bank accepted a NEGATIVE receipt (it keeps
 *    offering the data).
 * Source: Annex 1 to the EBICS specification, Return Codes, version 3.0 (29.03.2017).
 */

export const EBICS_OK = '000000';
export const EBICS_DOWNLOAD_POSTPROCESS_DONE = '011000';
export const EBICS_DOWNLOAD_POSTPROCESS_SKIPPED = '011001';

/** A return code is six digits (ebics_types_H005.xsd ReturnCodeType). */
export function isReturnCode(value: string): boolean {
  return /^\d{6}$/.test(value);
}
