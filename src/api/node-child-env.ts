/**
 * The one place a Node child (`spawn(process.execPath, ...)`) gets what it needs to START AS NODE.
 *
 * Every host that runs a child of its own binary hands it a scrubbed environment on purpose (the
 * settlement fetch, the shop channel, the plugin sandbox: nothing of this process leaks into a
 * child). Inside the desktop app (packaging/desktop), `process.execPath` is the Electron binary, which
 * acts as Node only while `ELECTRON_RUN_AS_NODE` is set. A scrubbed environment dropped it, so the
 * child started as the desktop app instead of running its script. This helper carries that one
 * variable over, and nothing else; on a plain Node runtime it adds nothing.
 *
 * Every spawn of `process.execPath` in src/ with its own `env` goes through here: a ratchet in
 * test/packaging/node-child-env.test.mjs refuses one that does not.
 */
export const RUNTIME_ENV_KEYS = ['ELECTRON_RUN_AS_NODE'] as const;

/** `env` plus the runtime variables of this process (only those that are set). */
export function nodeChildEnv<T extends Record<string, string | undefined>>(env: T, source: NodeJS.ProcessEnv = process.env): T {
  const out: Record<string, string | undefined> = { ...env };
  for (const k of RUNTIME_ENV_KEYS) if (source[k] !== undefined) out[k] = source[k];
  return out as T;
}
