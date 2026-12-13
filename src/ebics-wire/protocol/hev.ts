/**
 * hev.ts: HEV (Host EBICS Versions) negotiation (A36 D-A36.2).
 *
 * `ebicsHEVRequest` is UNAUTHENTICATED (HostID only) and lives in its own namespace
 * http://www.ebics.org/H000. The core calls it before any key exists; the response lists the protocol
 * versions the bank offers for the HostID. H005 present means proceed; anything else is
 * `unsupported_ebics_version`, NEVER a silent H004 fallback. HEV is host-level: at ZKB, which lists
 * H004 and H005 on one host, a subscriber not enabled for H005 surfaces only later, as 091002 on INI.
 *
 * The response is read by the same strict tokenizer in an HEV mode (its own namespace, its own
 * content model: SystemReturnCode, then VersionNumber elements). It is unsigned by design, so a
 * refusal is a protocol failure, never a trust verdict.
 */

import { el, serialize, type XmlNode } from './envelope.js';
import { NS, XmlRefusal, attributeValue, collapseToken, elementChildren, isElement, onlyAttributes, parseXmlDocument, simpleText } from './xml.js';

export const HEV_NS = NS.HEV;

export function buildHevRequest(hostId: string): XmlNode {
  return el('ebicsHEVRequest', [['xmlns', HEV_NS]], el('HostID', undefined, hostId));
}

/** The document as POSTed. */
export function serializeHevRequest(hostId: string): Uint8Array {
  return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>${serialize(buildHevRequest(hostId))}`, 'utf8');
}

export interface HevResponse {
  /** SystemReturnCode/ReturnCode ('000000' = EBICS_OK). */
  returnCode: string;
  /** The ProtocolVersion attribute of every VersionNumber element ('H004', 'H005', ...). */
  versions: string[];
}

const HEV_NAMESPACES: ReadonlySet<string> = new Set([NS.HEV, NS.XSI]);

/** An HEV answer is a return code and a few version numbers: anything above 1 MiB is refused unread. */
export const MAX_HEV_RESPONSE_BYTES = 1024 * 1024;

/** Parse an ebicsHEVResponse strictly; null when it is not a readable HEV response. */
export function parseHevResponse(input: Uint8Array | string): HevResponse | null {
  try {
    const root = parseXmlDocument(input, { namespaces: HEV_NAMESPACES, maxBytes: MAX_HEV_RESPONSE_BYTES });
    if (!isElement(root, NS.HEV, 'ebicsHEVResponse')) return null;
    onlyAttributes(root, [[NS.XSI, 'schemaLocation']]);
    const [system, ...versionEls] = elementChildren(root);
    if (!isElement(system, NS.HEV, 'SystemReturnCode')) return null;
    onlyAttributes(system, []);
    const [code, report, ...extra] = elementChildren(system);
    if (!isElement(code, NS.HEV, 'ReturnCode') || !isElement(report, NS.HEV, 'ReportText') || extra.length > 0) return null;
    onlyAttributes(code, []);
    onlyAttributes(report, []);
    const returnCode = collapseToken(simpleText(code));
    if (!/^\d{6}$/.test(returnCode)) return null;
    simpleText(report);
    const versions: string[] = [];
    for (const v of versionEls) {
      if (!isElement(v, NS.HEV, 'VersionNumber')) return null;
      onlyAttributes(v, [['', 'ProtocolVersion']]);
      const protocolVersion = attributeValue(v, 'ProtocolVersion');
      if (protocolVersion === undefined) return null;
      simpleText(v);
      versions.push(collapseToken(protocolVersion));
    }
    return { returnCode, versions };
  } catch (err) {
    if (err instanceof XmlRefusal) return null;
    throw err;
  }
}
