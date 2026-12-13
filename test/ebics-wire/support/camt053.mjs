/**
 * SYNTHETIC camt.053.001.08 day-end statements for the mock bank's EOP container (A36 section 7, R0).
 *
 * Synthetic by construction: invented IBANs (valid check digits, a clearing number no bank uses here),
 * invented names, amounts and references. Nothing is derived from any real statement or export.
 * The shape follows the Swiss Payment Standards camt.053 profile the successor rule reads (A36
 * section 4.4): `GrpHdr/MsgPgntn` (ZKB and SPS put the page there), `Stmt/ElctrncSeqNb` (per account,
 * restarting at 1 each calendar year), `FrToDt`, and the OPBD and CLBD balances that chain from one
 * day to the next. The wire never parses these files; the core's successor-rule tests do.
 */

function mod97(numeric) {
  let r = 0;
  for (const ch of numeric) r = (r * 10 + Number(ch)) % 97;
  return r;
}

/** A Swiss-format IBAN with valid check digits over a synthetic clearing number (09999). */
export function syntheticIban(accountNumber) {
  const account = String(accountNumber).padStart(12, '0').slice(-12);
  const bban = `09999${account}`;
  const rearranged = `${bban}121700`; // "CH" = 12 17, check digits 00
  const check = String(98 - mod97(rearranged)).padStart(2, '0');
  return `CH${check}${bban}`;
}

function amount(minor) {
  const abs = Math.abs(minor);
  return `${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

function balance(code, minor, date, currency, intermediate = false) {
  return (
    `<Bal><Tp><CdOrPrtry><Cd>${code}</Cd></CdOrPrtry>${intermediate ? '<SubTp><Cd>INTM</Cd></SubTp>' : ''}</Tp>` +
    `<Amt Ccy="${currency}">${amount(minor)}</Amt><CdtDbtInd>${minor < 0 ? 'DBIT' : 'CRDT'}</CdtDbtInd>` +
    `<Dt><Dt>${date}</Dt></Dt></Bal>`
  );
}

function entry(e, date, currency, ref) {
  const credit = e.minor >= 0;
  return (
    `<Ntry><Amt Ccy="${currency}">${amount(e.minor)}</Amt><CdtDbtInd>${credit ? 'CRDT' : 'DBIT'}</CdtDbtInd>` +
    `<Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>${date}</Dt></BookgDt><ValDt><Dt>${date}</Dt></ValDt>` +
    `<AcctSvcrRef>${ref}</AcctSvcrRef>` +
    `<BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>${credit ? 'RCDT' : 'ICDT'}</Cd><SubFmlyCd>AUTT</SubFmlyCd></Fmly></Domn></BkTxCd>` +
    `<NtryDtls><TxDtls><Refs><AcctSvcrRef>${ref}-1</AcctSvcrRef><EndToEndId>NOTPROVIDED</EndToEndId></Refs>` +
    `<Amt Ccy="${currency}">${amount(e.minor)}</Amt><CdtDbtInd>${credit ? 'CRDT' : 'DBIT'}</CdtDbtInd>` +
    `<RmtInf><Ustrd>${e.text ?? 'Synthetic booking'}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`
  );
}

/**
 * One day-end statement. `page` (optional) writes `GrpHdr/MsgPgntn` for a split statement, and marks
 * the balance that falls between pages as intermediate (SubTp INTM: a first page closes, a later page
 * opens, on an INTM balance; SPS IG Cash Management 2.3 section 3.11). `copy` writes `CpyDplcInd` DUPL.
 * Amounts are minor units.
 */
export function camt053Statement(s) {
  const currency = s.currency ?? 'CHF';
  const year = s.date.slice(0, 4);
  const msgId = s.msgId ?? `SYN${s.date.replace(/-/g, '')}${String(s.seq).padStart(4, '0')}`;
  const pagination = s.page === undefined ? '' : `<MsgPgntn><PgNb>${s.page.number}</PgNb><LastPgInd>${s.page.last}</LastPgInd></MsgPgntn>`;
  const closing = s.opening + (s.entries ?? []).reduce((sum, e) => sum + e.minor, 0);
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>` +
      `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt>` +
      `<GrpHdr><MsgId>${msgId}</MsgId><CreDtTm>${s.date}T23:30:00+02:00</CreDtTm>${pagination}</GrpHdr>` +
      `<Stmt><Id>${msgId}-S</Id><ElctrncSeqNb>${s.seq}</ElctrncSeqNb>${s.copy ? '<CpyDplcInd>DUPL</CpyDplcInd>' : ''}` +
      `<CreDtTm>${s.date}T23:30:00+02:00</CreDtTm>` +
      `<FrToDt><FrDtTm>${s.date}T00:00:00+02:00</FrDtTm><ToDtTm>${s.date}T23:59:59+02:00</ToDtTm></FrToDt>` +
      `<Acct><Id><IBAN>${s.iban}</IBAN></Id><Ccy>${currency}</Ccy><Ownr><Nm>Synthetic Test GmbH</Nm></Ownr></Acct>` +
      balance('OPBD', s.opening, s.date, currency, s.page !== undefined && s.page.number > 1) +
      balance('CLBD', closing, s.date, currency, s.page !== undefined && !s.page.last) +
      (s.entries ?? []).map((e, k) => entry(e, s.date, currency, `SYN-${year}-${s.seq}-${k + 1}`)).join('') +
      `</Stmt></BkToCstmrStmt></Document>`,
    'utf8',
  );
}

function addDays(date, n) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** One day-end statement split over two pages (one message id, one ElctrncSeqNb, `MsgPgntn` 1 and 2). */
export function splitStatement({ iban, seq, date, opening, entries }) {
  const half = Math.ceil(entries.length / 2);
  const first = entries.slice(0, half);
  const firstClosing = opening + first.reduce((sum, e) => sum + e.minor, 0);
  return [
    camt053Statement({ iban, seq, date, opening, entries: first, page: { number: 1, last: false } }),
    camt053Statement({ iban, seq, date, opening: firstClosing, entries: entries.slice(half), page: { number: 2, last: true } }),
  ];
}

/**
 * A chain of consecutive day-end statements whose balances chain (each OPBD is the previous CLBD).
 * Numbers restart at 1 on a year turn. Returns [{ seq, date, opening, closing, bytes, name }].
 */
export function statementChain({ iban, firstSeq, firstDate, opening, days }) {
  const out = [];
  let seq = firstSeq;
  let date = firstDate;
  let balanceMinor = opening;
  for (let k = 0; k < days.length; k += 1) {
    if (k > 0) {
      const next = addDays(date, 1);
      seq = next.slice(0, 4) !== date.slice(0, 4) ? 1 : seq + 1;
      date = next;
    }
    const entries = days[k].entries ?? [];
    const bytes = camt053Statement({ iban, seq, date, opening: balanceMinor, entries });
    const closing = balanceMinor + entries.reduce((sum, e) => sum + e.minor, 0);
    out.push({ seq, date, opening: balanceMinor, closing, bytes, name: `camt.053_${iban}_${date}_${seq}.xml` });
    balanceMinor = closing;
  }
  return out;
}
