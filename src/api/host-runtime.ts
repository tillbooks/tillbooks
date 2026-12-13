/**
 * The host live-wire seam (D108, D266). The core ships a structurally complete EBICS client whose
 * transport SEAM degrades honestly (`needs_bank_transport`) instead of opening a socket. The bank wire
 * itself is `src/ebics-wire`, a module of this package that imports nothing from the core. This file is
 * the one place the packaged `till` CLI / Studio attaches a wire, WITHOUT the core importing it.
 *
 * Which wire, one operator setting (`TILL_EBICS_RUNTIME`):
 *  - unset: the wire that ships with TILL (the default since D266);
 *  - `off`: no wire at all. Every EBICS network step degrades as `needs_bank_transport`, no keystore is
 *    opened and no socket to a bank can be opened by this process;
 *  - anything else: a module specifier the operator names (their own build of the wire), loaded instead.
 *
 * How the attachment stays clean:
 *  - No wire is named by a static import here. It is reached ONLY through a runtime `import()`, behind
 *    the contract-version check, so this is the one door (`test/style/ebics-wire-seam.test.mjs`).
 *  - The core keeps custody: the signing keystore is the core's own `fileEbicsKeystore` (local crypto,
 *    private material never leaves it, consistent with D29). The wire supplies ONLY the live socket.
 *  - A broken wire is LOUD, not silent: if the wire cannot be built (missing module, unexpected exports,
 *    a keystore that does not open with the passphrase it was given), this throws rather than quietly
 *    falling back to offline. A live contract silently degrading to "offline" is the failure mode we
 *    most want to avoid.
 *
 * The `fetchBankKeys` composition (design 4.2 option a). The core's `createEbicsHttpsTransport`
 * degrades HPB even when wired, because parsing the bank's returned public keys into fingerprints is
 * runtime work. So the live transport delegates every method to `createEbicsHttpsTransport({ wire })`
 * EXCEPT `fetchBankKeys`, which it overrides with the wire's HPB parser. The core's pin/compare logic
 * is untouched: the wire only produces hashes, the core decides trust.
 *
 * A36, the core's duties toward the wire (`docs/ebics-wire/design-decisions.md` A36-7, W2):
 *  - CONTRACT VERSION 2, EXACTLY. The module must export `WIRE_CONTRACT_VERSION === 2` (a number,
 *    strictly equal). A missing export, an older or newer wire, or the string '2' is refused at boot:
 *    an older wire satisfies the old duck-typed shape and verifies nothing (design D-1).
 *  - THE UNTRUSTED-BYTES FOLDER. `untrustedDir` is `<keystore file>.untrusted`, beside the keystore,
 *    never inside E00, the SQLite folder or a backup set: where the wire keeps the raw bytes of the last
 *    20 refused answers, to tell a verifier bug from interference (§4.2).
 *  - EVERY HASH HPB RETURNS. The bank's certificate hashes (what a person compares against the bank's
 *    published sheet) and classic key hashes travel into the pin beside the SPKI fingerprints; the
 *    wire's pin gate compares every hash the pin holds.
 *  - THE KEYSTORE FILE. `TILL_EBICS_KEYSTORE_PATH`, else `<support dir>/ebics/keystore.v1` for the
 *    bundled wire. A wire the operator names still has to name the path (unchanged).
 *  - THE PASSPHRASE (D266). `TILL_EBICS_KEYSTORE_PASSPHRASE` wins: it is deleted from this process's
 *    environment once read, which keeps it from later child processes but NOT from `ps -E` for this
 *    process. Without it, the passphrase is one TILL makes and keeps on the device
 *    (`ebics-keystore-unlock.ts`: the macOS Keychain, else a file beside the keystore), stored the
 *    moment before the first key is written and not earlier. No secrecy beyond that is claimed: OD-2
 *    leaves no order-signing key in the keystore (§4.2).
 *  - An extra TLS anchor (`TILL_EBICS_CA_FILE`) exists for the local mock bank only: a wire built with
 *    one refuses every host that is not loopback (`extra_trust_anchor_refused`, §4.6).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  fileEbicsKeystore,
  KEYSTORE_CHANGED_ELSEWHERE,
  type FileEbicsKeystore,
  type PassphraseProvider,
} from '../core/banking/ebics/keystore-file.js';
import { createEbicsHttpsTransport, type EbicsWire } from '../core/banking/ebics/transport-https.js';
import { noteConnectionUse } from '../core/egress/connections.js';
import type {
  EbicsConnectionRef,
  EbicsKeyHashes,
  EbicsKeystorePort,
  EbicsSigningKeystore,
  EbicsTransportPort,
} from '../core/context.js';
import { resolveSupportDir } from './db-path.js';
import {
  devicePassphraseStore,
  EBICS_KEYSTORE_UNLOCK_ENV,
  generateKeystorePassphrase,
  resolveUnlockMode,
  type DevicePassphraseStore,
  type DeviceUnlockMode,
} from './ebics-keystore-unlock.js';

/** Which wire to attach: unset = the bundled one, `off` = none, anything else = that module. */
export const EBICS_RUNTIME_ENV = 'TILL_EBICS_RUNTIME';
/** The value of `TILL_EBICS_RUNTIME` that attaches no wire. */
export const EBICS_RUNTIME_OFF = 'off';
/** The wire that ships with TILL, as a module specifier (resolved beside this file in the build). */
export const BUNDLED_EBICS_WIRE = new URL('../ebics-wire/index.js', import.meta.url).href;
/** The passphrase-encrypted keystore file the live wire signs and decrypts with. */
export const EBICS_KEYSTORE_PATH_ENV = 'TILL_EBICS_KEYSTORE_PATH';
/**
 * The keystore passphrase, for an operator who keeps it in their own secret store. Sensitive. It wins
 * over the passphrase TILL keeps on the device, and with `TILL_EBICS_KEYSTORE_UNLOCK=env` it is the only
 * source: without it the store then stays locked and every channel verb refuses `keystore_locked`.
 */
export const EBICS_KEYSTORE_PASSPHRASE_ENV = 'TILL_EBICS_KEYSTORE_PASSPHRASE';
export { EBICS_KEYSTORE_UNLOCK_ENV };

/** The keystore file of the bundled wire when the operator names none. */
export function defaultEbicsKeystorePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveSupportDir(env), 'ebics', 'keystore.v1');
}
/** A PEM file whose certificate is ADDED as an extra TLS trust anchor (a private/test CA). Optional;
 *  production leaves it unset and rides the platform anchors. It only ever ADDS trust: verification is
 *  never disabled. */
export const EBICS_CA_FILE_ENV = 'TILL_EBICS_CA_FILE';

/** The wire/core contract version this core speaks (A36, download only). The module must export it. */
export const EBICS_WIRE_CONTRACT_VERSION = 2;

/** The public shape a wire module must expose. This is a CONTRACT the module fulfils (the surface of
 *  `src/ebics-wire`), declared structurally so no static import is needed. */
export interface HostWireModule {
  WIRE_CONTRACT_VERSION: number;
  createEbicsWire(opts: {
    keystore: EbicsSigningKeystore;
    tls?: { minVersion?: 'TLSv1.2' | 'TLSv1.3'; ca?: Array<string | Uint8Array> };
    untrustedDir?: string;
  }): EbicsWire;
  createEbicsTransport(opts: { wire: EbicsWire }): {
    wire: EbicsWire;
    fetchBankKeys(req: { connection: EbicsConnectionRef }):
      | {
          ok: true;
          bankKeyHashes: {
            authentication: string;
            encryption: string;
            /** SHA-256 over each bank certificate DER, per purpose (H005 with certificates). */
            certificateHashes?: Partial<Record<'authentication' | 'encryption', string>>;
            /** The classic EBICS key hash of each bank key, per purpose. */
            keyHashes?: Partial<Record<'authentication' | 'encryption', string>>;
          };
        }
      | { ok: false; reason: string; codes?: { technical: string | null; business: string | null }; detail?: string };
  };
}

/** The ports a live host runtime supplies. Both absent means "no live wire", the honest OSS default. */
export interface HostEbicsPorts {
  ebicsTransport?: EbicsTransportPort;
  ebicsKeystore?: EbicsKeystorePort;
  /**
   * D142: how to build the SAME live wire again in another thread (the `till up` sync worker), read
   * once at boot. An environment passphrase travels IN MEMORY (the process already holds it, in the
   * keystore's provider): the worker receives it through `workerData`, never through the environment,
   * which this module cleared. A device-kept passphrase does not travel at all: the worker reads the
   * same place again (`unlock`). Absent exactly when no wire is attached.
   */
  recipe?: EbicsRuntimeRecipe;
}

/** D142: everything needed to rebuild the live wire in a worker thread. */
export interface EbicsRuntimeRecipe {
  specifier: string;
  keystorePath: string;
  /** The passphrase from the environment. When present it is the only source. */
  passphrase?: string;
  /** Where TILL keeps the passphrase on this device, when the environment gave none. */
  unlock?: DeviceUnlockMode;
  caFile?: string;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    throw new Error(
      `${EBICS_RUNTIME_ENV} names a wire module but ${name} is not set. ` +
        `Set ${name}, unset ${EBICS_RUNTIME_ENV} to use the wire that ships with TILL, ` +
        `or set ${EBICS_RUNTIME_ENV}=${EBICS_RUNTIME_OFF} to run without a bank wire.`,
    );
  }
  return value;
}

function isHostWireModule(mod: unknown): mod is HostWireModule {
  return (
    typeof mod === 'object' &&
    mod !== null &&
    typeof (mod as { createEbicsWire?: unknown }).createEbicsWire === 'function' &&
    typeof (mod as { createEbicsTransport?: unknown }).createEbicsTransport === 'function'
  );
}

/**
 * W2: refuse any module that does not declare EXACTLY this core's contract version, a number strictly
 * equal to 2. Throws (loud at boot), never degrades: a live wire the owner asked for must not quietly
 * become a different one.
 */
export function assertWireContract(mod: unknown, specifier: string): asserts mod is HostWireModule {
  if (!isHostWireModule(mod)) {
    throw new Error(
      `The EBICS wire module ("${specifier}") does not export ` +
        `createEbicsWire + createEbicsTransport. It is not a compatible EBICS wire build.`,
    );
  }
  const version = (mod as { WIRE_CONTRACT_VERSION?: unknown }).WIRE_CONTRACT_VERSION;
  if (typeof version !== 'number' || version !== EBICS_WIRE_CONTRACT_VERSION) {
    throw new Error(
      `The EBICS wire module ("${specifier}") declares wire contract ` +
        `${version === undefined ? 'none' : JSON.stringify(version)}; this TILL needs exactly ${EBICS_WIRE_CONTRACT_VERSION} ` +
        `(A36, download only, every answer authenticated). Use the wire that ships with this TILL.`,
    );
  }
}

/** Where the wire keeps the raw bytes of refused answers: beside the keystore file (§4.2, W2). */
export function untrustedDirFor(keystorePath: string): string {
  return `${keystorePath}.untrusted`;
}

/**
 * Resolve the host's live EBICS wire, or return `{}` when it is switched off.
 *
 * `TILL_EBICS_RUNTIME` unset -> the wire that ships with TILL, its keystore under the support folder.
 * `off` -> `{}` (no wire, honest degrade). Anything else -> that module, with the keystore path the
 * operator names. A misconfiguration throws (a requested live wire must not silently become offline).
 *
 * Nothing is created here: no folder, no keystore file, no stored passphrase. Those appear when a person
 * first generates keys for a bank connection (`deviceUnlockedKeystore`).
 */
export async function resolveEbicsRuntime(): Promise<HostEbicsPorts> {
  const raw = process.env[EBICS_RUNTIME_ENV]?.trim() ?? '';
  if (raw.toLowerCase() === EBICS_RUNTIME_OFF) return {};
  const external = raw !== '';
  const specifier = external ? raw : BUNDLED_EBICS_WIRE;

  const configuredPath = process.env[EBICS_KEYSTORE_PATH_ENV]?.trim() ?? '';
  const keystorePath = external ? requireEnv(EBICS_KEYSTORE_PATH_ENV) : configuredPath !== '' ? configuredPath : defaultEbicsKeystorePath();
  const envPassphrase = process.env[EBICS_KEYSTORE_PASSPHRASE_ENV];
  const passphrase = envPassphrase !== undefined && envPassphrase !== '' ? envPassphrase : undefined;
  const mode = resolveUnlockMode(process.env[EBICS_KEYSTORE_UNLOCK_ENV], { external });
  const caFile = process.env[EBICS_CA_FILE_ENV];
  const recipe: EbicsRuntimeRecipe = {
    specifier,
    keystorePath,
    ...(passphrase !== undefined ? { passphrase } : mode !== 'env' ? { unlock: mode } : {}),
    ...(caFile !== undefined && caFile.trim() !== '' ? { caFile } : {}),
  };
  // The environment passphrase is deleted before anything else can read or inherit it (later child
  // processes and the D142 sync worker, which receives the recipe instead). `ps -E` still shows this
  // process's initial environment, so no secrecy is claimed (A36 §4.2).
  if (recipe.passphrase !== undefined) delete process.env[EBICS_KEYSTORE_PASSPHRASE_ENV];
  return { ...(await buildEbicsPorts(recipe)), recipe };
}

/** How long a "locked" answer stands before the device is asked again. */
const LOCKED_RECHECK_MS = 15_000;

/**
 * The keystore whose passphrase TILL keeps on the device (D266).
 *
 *  - A stored passphrase opens the keystore, as an environment passphrase would.
 *  - Nothing stored and no keystore file: a fresh store. A passphrase is made in memory and is written
 *    to the device the moment BEFORE the first key is generated, so a keystore file never exists without
 *    its passphrase, and a TILL that never connects a bank never stores anything.
 *  - Nothing stored but a keystore file is there (a file copied from another machine, a deleted
 *    Keychain item): `locked`. Never a new passphrase, never new keys over that file.
 *  - The place cannot be read (a locked login Keychain): `locked` as well, for the same reason.
 *
 * A stored passphrase is never overwritten. If another process stored one first, `generate` refuses with
 * `keystore_changed_elsewhere` (the keystore's own refusal for "this is no longer the file I read") and
 * takes the stored passphrase, so the attempt after that one works.
 */
export function deviceUnlockedKeystore(keystorePath: string, store: DevicePassphraseStore): FileEbicsKeystore {
  let pending: string | null = null;
  let committed = false;
  let lockedSince = Number.NEGATIVE_INFINITY;
  const provider: PassphraseProvider = () => {
    // A locked store is asked for its state on every status read. Do not run the Keychain command for
    // each of them: an answer of "locked" stands for a short while.
    if (Date.now() - lockedSince < LOCKED_RECHECK_MS) return null;
    let stored: string | null;
    try {
      stored = store.read();
    } catch {
      lockedSince = Date.now();
      return null;
    }
    if (stored !== null) {
      committed = true;
      return stored;
    }
    if (existsSync(keystorePath)) {
      lockedSince = Date.now();
      return null;
    }
    pending ??= generateKeystorePassphrase();
    return pending;
  };
  const inner = fileEbicsKeystore(keystorePath, provider);
  const commit = (): void => {
    if (committed || pending === null) return;
    if (store.create(pending) === 'created') {
      committed = true;
      return;
    }
    // Another process stored its passphrase first. This attempt is refused, as before. The passphrase
    // made here was never written anywhere, so it is dropped and the store is opened with the stored
    // one: the next attempt then works, also when the other process has since removed the keystore
    // file (connect, then retire). If the stored one cannot be read now, nothing changes here and the
    // next attempt is refused the same way, so no keystore is ever written under a passphrase that is
    // stored nowhere.
    let stored: string | null = null;
    try {
      stored = store.read();
    } catch {
      stored = null;
    }
    if (stored !== null) {
      pending = null;
      committed = true;
      inner.unlock(stored);
    }
    throw new Error(KEYSTORE_CHANGED_ELSEWHERE);
  };
  return {
    ...inner,
    generate(input) {
      // `state()` consults the provider when the store is not open yet, so `pending` is settled here.
      if (inner.state?.() === 'ready') commit();
      return inner.generate(input);
    },
  };
}

/**
 * Build the live ports from a recipe: the core file keystore, the wire module, the composed transport.
 * The boot path above and the D142 sync worker both build through here, so the worker's wire is the
 * boot wire, rule for rule.
 *
 * The keystore opens one of three ways. With an environment passphrase it is unlocked at once, and a
 * failure to open is a throw (loud, not deferred): `unlock` returns true for a not-yet-created file
 * (the first ceremony), so a false result means a real problem, and it never mints fresh keys over an
 * existing file. With a device-kept passphrase it opens on first use (`deviceUnlockedKeystore`).
 * With neither it stays `locked` and every channel verb refuses loudly at call time (`keystore_locked`,
 * US-A36.2).
 */
export async function buildEbicsPorts(recipe: EbicsRuntimeRecipe): Promise<Pick<HostEbicsPorts, 'ebicsTransport' | 'ebicsKeystore'>> {
  const { specifier, keystorePath, passphrase } = recipe;
  let keystore: FileEbicsKeystore;
  if (passphrase !== undefined) {
    keystore = fileEbicsKeystore(keystorePath, () => passphrase);
    if (!keystore.unlock(passphrase)) {
      const why =
        keystore.state?.() === 'unavailable'
          ? 'the keystore file is unreadable or corrupt'
          : `it did not unlock with ${EBICS_KEYSTORE_PASSPHRASE_ENV} (wrong passphrase)`;
      throw new Error(
        `The EBICS keystore at ${keystorePath} could not be opened: ${why}. ` +
          `The file is left untouched (a wrong passphrase never mints fresh keys).`,
      );
    }
  } else if (recipe.unlock !== undefined) {
    // TILL's own `ebics` folder is closed to other users; a folder the user named is left as it is.
    const store = devicePassphraseStore(recipe.unlock, keystorePath, {
      tightenFolder: keystorePath === defaultEbicsKeystorePath(),
    });
    keystore = deviceUnlockedKeystore(keystorePath, store);
  } else {
    keystore = fileEbicsKeystore(keystorePath);
  }

  let mod: unknown;
  try {
    mod = await import(specifier);
  } catch (cause) {
    throw new Error(
      `Failed to load the EBICS wire module ("${specifier}"): ` +
        `${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  assertWireContract(mod, specifier);

  const tls = readTlsOptions(recipe.caFile);
  const untrustedDir = untrustedDirFor(keystorePath);
  const wire = notedWire(mod.createEbicsWire(tls !== undefined ? { keystore, tls, untrustedDir } : { keystore, untrustedDir }));
  const ebicsTransport = composeLiveTransport(wire, mod);
  return { ebicsTransport, ebicsKeystore: keystore };
}

/**
 * E07: the live wire, with its note to the standing egress indicator. Every EBICS order is one call
 * of the wire, and the wire's socket lives in a worker thread, where the indicator's socket count
 * cannot see it. So the bank's host is noted here, right before each order goes to the wire. The
 * degrade path has no wire and therefore notes nothing: no request, no note.
 */
export function notedWire(wire: EbicsWire): EbicsWire {
  return (req) => {
    noteConnectionUse('bank', req.connection?.hostUrl);
    return wire(req);
  };
}

/** Read the optional extra TLS trust anchor, or undefined (platform anchors only). Never disables verification. */
function readTlsOptions(caFile: string | undefined): { ca: Array<string | Uint8Array> } | undefined {
  if (caFile === undefined || caFile.trim() === '') return undefined;
  const pem = readFileSync(caFile);
  return { ca: [pem] };
}

/**
 * Compose the full `EbicsTransportPort`: the core seam handles every method with the live `wire`, and
 * `fetchBankKeys` is overridden with the wire's HPB parser (design 4.2 option a). Banks
 * publish only X002 (authentication) and E002 (encryption) on HPB, so `electronicSignature` has no
 * bank value and is carried as an empty string. The certificate hashes and classic key hashes are KEPT
 * (W2): they are what a person compares against the bank's sheet, and the pin carries them.
 */
export function composeLiveTransport(wire: EbicsWire, mod: HostWireModule): EbicsTransportPort {
  const base = createEbicsHttpsTransport({ wire });
  const parser = mod.createEbicsTransport({ wire });
  return {
    ...base,
    fetchBankKeys(req) {
      const parsed = parser.fetchBankKeys(req);
      // Defence against a drifted/async host module: the contract is a synchronous union. Anything
      // else (a Promise, a malformed object) becomes a diagnosable reason, never an undefined one that
      // would surface downstream as `channel_unreachable` with no explanation.
      if (parsed === null || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
        return { ok: false, reason: 'ebics_wire_contract_error' };
      }
      if (!parsed.ok) {
        return {
          ok: false,
          reason: parsed.reason ?? 'unreadable_hpb_order_data',
          ...(parsed.codes !== undefined ? { codes: parsed.codes } : {}),
          ...(parsed.detail !== undefined ? { detail: parsed.detail } : {}),
        };
      }
      const b = parsed.bankKeyHashes;
      if (b === null || typeof b !== 'object' || typeof b.authentication !== 'string' || typeof b.encryption !== 'string') {
        return { ok: false, reason: 'ebics_wire_contract_error' };
      }
      const bankKeyHashes: EbicsKeyHashes = {
        electronicSignature: '',
        authentication: b.authentication,
        encryption: b.encryption,
        ...(b.certificateHashes !== undefined ? { certificateHashes: { ...b.certificateHashes } } : {}),
        ...(b.keyHashes !== undefined ? { keyHashes: { ...b.keyHashes } } : {}),
      };
      return { ok: true, bankKeyHashes };
    },
  };
}
